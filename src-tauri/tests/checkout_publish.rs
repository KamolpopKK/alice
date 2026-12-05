//! Publishing for review against a real bare remote that records push options the way GitLab reads them:
//! every outgoing commit is shown first, the push is fast-forward only and re-checked, a Draft MR is
//! requested only when none exists, and nothing ever merges.

use alice_desktop::checkout::{new_merge_request_url, publish, publish_preview, redact, PublishInput, PublishPreview};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const T: Duration = Duration::from_secs(10);

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.test")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.test")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .expect("git must be installed");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn hook(dir: &Path, name: &str, body: &str) {
    let path = dir.join("hooks").join(name);
    std::fs::write(&path, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}

struct Repo {
    tmp: tempfile::TempDir,
    work: PathBuf,
    bare: PathBuf,
}

impl Repo {
    /// Push options the remote received on the last push, one per line (empty when none).
    fn options(&self) -> String {
        std::fs::read_to_string(self.bare.join("push-options.txt")).unwrap_or_default().trim().to_string()
    }
    fn commit(&self, file: &str, body: &str, msg: &str) {
        std::fs::write(self.work.join(file), body).unwrap();
        git(&self.work, &["add", file]);
        git(&self.work, &["commit", "-q", "-m", msg]);
    }
}

/// `main` pushed; a local `feature/refund` branch not on the remote yet. The remote records push options.
fn repo() -> Repo {
    let tmp = tempfile::tempdir().unwrap();
    let bare = tmp.path().join("remote.git");
    let work = tmp.path().join("work");
    std::fs::create_dir_all(work.join("specs")).unwrap();
    git(tmp.path(), &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
    git(&bare, &["config", "receive.advertisePushOptions", "true"]);
    hook(&bare, "post-receive", "#!/bin/sh\n: > push-options.txt\ni=0\nwhile [ \"$i\" -lt \"${GIT_PUSH_OPTION_COUNT:-0}\" ]; do eval \"echo \\\"\\$GIT_PUSH_OPTION_$i\\\"\" >> push-options.txt; i=$((i+1)); done\n");
    git(&work, &["init", "-q", "-b", "main"]);
    git(&work, &["config", "commit.gpgsign", "false"]);
    std::fs::write(work.join("specs/a.md"), "# A\n").unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-q", "-m", "spec"]);
    git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&work, &["push", "-q", "origin", "main"]);
    git(&work, &["switch", "-q", "-c", "feature/refund"]);
    let r = Repo { tmp, work, bare };
    r.commit("specs/a.md", "# A v2\n", "Refund: first draft");
    r.commit("specs/b.md", "# B\n", "Refund: edge cases");
    r
}

fn input(p: &PublishPreview, title: &str, description: &str) -> PublishInput {
    PublishInput {
        branch: p.branch.clone(),
        head_sha: p.head_sha.clone(),
        remote_head_sha: p.remote_head_sha.clone(),
        target_branch: "main".into(),
        title: Some(title.into()),
        description: Some(description.into()),
    }
}

#[test]
fn the_preview_lists_every_commit_the_push_would_publish() {
    let r = repo();
    let p = publish_preview(&r.work, T).unwrap();
    assert_eq!((p.remote.as_str(), p.branch.as_str(), p.remote_head_sha.as_deref()), ("origin", "feature/refund", None));
    assert_eq!(p.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["Refund: edge cases", "Refund: first draft"]);
    assert_eq!(p.commits_total, 2);
    assert_eq!(p.head_sha, git(&r.work, &["rev-parse", "HEAD"]));
    // ดูอย่างเดียว: ยังไม่มี branch บน remote
    assert!(git(&r.bare, &["branch", "--list", "feature/refund"]).is_empty());
}

#[test]
fn a_new_branch_is_pushed_as_reviewed_with_a_draft_merge_request_request_and_no_upstream_change() {
    let r = repo();
    let p = publish_preview(&r.work, T).unwrap();
    let mut no_details = input(&p, "", "");
    assert_eq!(publish(&r.work, &no_details, false, T).unwrap_err().code, "INVALID_REQUEST");
    no_details.title = Some("Refund spec".into());
    assert_eq!(publish(&r.work, &no_details, false, T).unwrap_err().code, "INVALID_REQUEST");
    assert!(git(&r.bare, &["branch", "--list", "feature/refund"]).is_empty(), "nothing pushed without details");

    let done = publish(&r.work, &input(&p, "Refund spec", "Adds refunds.\nSee the flow."), false, T).unwrap();
    assert!(done.requested_merge_request);
    assert_eq!(git(&r.bare, &["rev-parse", "refs/heads/feature/refund"]), p.head_sha);
    assert_eq!(
        r.options(),
        "merge_request.create\nmerge_request.draft\nmerge_request.target=main\nmerge_request.title=Refund spec\nmerge_request.description=Adds refunds.<br>See the flow."
    );
    // ไม่แตะ config ของ branch (ไม่ตั้ง upstream ให้เอง)
    assert!(Command::new("git").arg("-C").arg(&r.work).args(["config", "--get", "branch.feature/refund.remote"]).output().unwrap().stdout.is_empty());
}

#[test]
fn an_existing_merge_request_is_reused_without_new_details_or_options() {
    let r = repo();
    let p = publish_preview(&r.work, T).unwrap();
    publish(&r.work, &input(&p, "Refund spec", "Adds refunds."), false, T).unwrap();
    r.commit("specs/b.md", "# B v2\n", "Refund: review fixes");
    let p = publish_preview(&r.work, T).unwrap();
    assert_eq!(p.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["Refund: review fixes"]);
    let mut again = input(&p, "", "");
    again.title = None;
    again.description = None;
    let done = publish(&r.work, &again, true, T).unwrap();
    assert!(!done.requested_merge_request);
    assert_eq!(r.options(), "", "the existing MR's title and description are left alone");
    assert_eq!(git(&r.bare, &["rev-parse", "refs/heads/feature/refund"]), git(&r.work, &["rev-parse", "HEAD"]));
}

#[test]
fn anything_that_moved_after_the_review_must_be_confirmed_again_and_nothing_is_forced() {
    let r = repo();
    let p = publish_preview(&r.work, T).unwrap();
    r.commit("specs/c.md", "# C\n", "late commit");
    let e = publish(&r.work, &input(&p, "Refund spec", "Adds refunds."), false, T).unwrap_err();
    assert_eq!(e.code, "CHECKOUT_CHANGED");
    assert!(git(&r.bare, &["branch", "--list", "feature/refund"]).is_empty());

    // คนอื่น push branch เดียวกันขึ้นไปก่อน
    let p = publish_preview(&r.work, T).unwrap();
    let other = r.tmp.path().join("other");
    git(r.tmp.path(), &["clone", "-q", r.bare.to_str().unwrap(), other.to_str().unwrap()]);
    git(&other, &["switch", "-q", "-c", "feature/refund"]);
    std::fs::write(other.join("specs/z.md"), "# Z\n").unwrap();
    git(&other, &["add", "."]);
    git(&other, &["-c", "commit.gpgsign=false", "commit", "-q", "-m", "someone else"]);
    git(&other, &["push", "-q", "origin", "feature/refund"]);
    let theirs = git(&r.bare, &["rev-parse", "refs/heads/feature/refund"]);
    assert_eq!(publish(&r.work, &input(&p, "Refund spec", "Adds refunds."), false, T).unwrap_err().code, "CHECKOUT_CHANGED");
    assert_eq!(publish_preview(&r.work, T).unwrap_err().code, "REMOTE_AHEAD");
    assert_eq!(git(&r.bare, &["rev-parse", "refs/heads/feature/refund"]), theirs, "the remote branch is never overwritten");
}

#[test]
fn nothing_to_publish_a_detached_head_and_an_unreachable_remote_are_refused() {
    let r = repo();
    let p = publish_preview(&r.work, T).unwrap();
    publish(&r.work, &input(&p, "Refund spec", "Adds refunds."), false, T).unwrap();
    assert_eq!(publish_preview(&r.work, T).unwrap_err().code, "NOTHING_TO_PUBLISH");
    git(&r.work, &["remote", "set-url", "origin", r.tmp.path().join("missing.git").to_str().unwrap()]);
    assert_eq!(publish_preview(&r.work, T).unwrap_err().code, "REMOTE_UNVERIFIABLE");
    git(&r.work, &["switch", "-q", "--detach"]);
    assert_eq!(publish_preview(&r.work, T).unwrap_err().code, "CHECKOUT_DETACHED");
}

#[test]
fn a_rejected_push_is_reported_without_credentials() {
    let r = repo();
    hook(&r.bare, "pre-receive", "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
    let p = publish_preview(&r.work, T).unwrap();
    let e = publish(&r.work, &input(&p, "Refund spec", "Adds refunds."), false, T).unwrap_err();
    assert_eq!(e.code, "PUSH_FAILED");
    assert!(git(&r.bare, &["branch", "--list", "feature/refund"]).is_empty());
    assert_eq!(redact("failed to push to 'https://writer:glpat-secret@gitlab.example.test/acme/checkout.git'"), "failed to push to 'https://gitlab.example.test/acme/checkout.git'");
}

#[test]
fn the_fallback_page_opens_a_prefilled_draft_merge_request_on_the_remote_host() {
    let url = new_merge_request_url("https://writer:secret@gitlab.example.test/acme/checkout.git", "acme/checkout", "feature/refund", "main", "Refund spec", "Adds refunds.").unwrap();
    assert!(url.starts_with("https://gitlab.example.test/acme/checkout/-/merge_requests/new?"), "{url}");
    assert!(!url.contains("secret"));
    assert!(url.contains("source_branch%5D=feature%2Frefund") && url.contains("Draft%3A+Refund+spec"), "{url}");
    assert!(new_merge_request_url("git@gitlab.example.test:acme/checkout.git", "acme/checkout", "b", "main", "t", "d").unwrap().starts_with("https://gitlab.example.test/acme/checkout/"));
    assert!(new_merge_request_url("ssh://git@gitlab.example.test:2222/acme/checkout.git", "acme/checkout", "b", "main", "t", "d").unwrap().starts_with("https://gitlab.example.test/acme/"));
    assert_eq!(new_merge_request_url("/tmp/remote.git", "acme/checkout", "b", "main", "t", "d"), None);
}

#[test]
fn the_webview_gets_the_two_publish_commands_and_still_no_shell() {
    let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
    let permissions: Vec<&str> = capability["permissions"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
    for p in ["allow-checkout-publish-preview", "allow-checkout-publish"] {
        assert!(permissions.contains(&p), "{p}");
    }
    assert!(permissions.iter().all(|p| !p.starts_with("shell:") && !p.starts_with("fs:")));
    let build = include_str!("../build.rs");
    assert!(build.contains("\"checkout_publish_preview\"") && build.contains("\"checkout_publish\""));
}
