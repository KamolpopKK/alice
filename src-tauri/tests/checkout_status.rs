//! A local checkout's state read from real Git repositories: not committed, not pushed, pushed, with a
//! merge request, and unverifiable when the remote cannot be checked.

use alice_desktop::checkout::{combine, inspect, remote_project, should_ask_server, CheckoutStatus, CheckoutStore, RemoteHead, ServerView, Stage};
use serde_json::json;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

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

struct Repo {
    _tmp: tempfile::TempDir,
    work: std::path::PathBuf,
    bare: std::path::PathBuf,
}

/// A work tree on `main` with one commit pushed to a bare remote, on branch `feature/refund`.
fn repo() -> Repo {
    let tmp = tempfile::tempdir().unwrap();
    let bare = tmp.path().join("remote.git");
    let work = tmp.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    git(tmp.path(), &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
    git(&work, &["init", "-q", "-b", "main"]);
    std::fs::create_dir_all(work.join("specs")).unwrap();
    std::fs::write(work.join("specs/a.md"), "# A\n").unwrap();
    git(&work, &["add", "."]);
    git(&work, &["commit", "-q", "-m", "spec"]);
    git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&work, &["push", "-q", "origin", "main"]);
    git(&work, &["switch", "-q", "-c", "feature/refund"]);
    Repo { _tmp: tmp, work, bare }
}

const T: Duration = Duration::from_secs(10);
const NO_SERVER: ServerView = ServerView { spec_project: None, branch: None };

fn status(dir: &Path, server: ServerView) -> CheckoutStatus {
    combine(&inspect(dir, T).unwrap(), &server).unwrap()
}

#[test]
fn bind_accepts_only_a_git_checkout_and_keeps_its_top_folder_on_this_machine() {
    let r = repo();
    let config = tempfile::tempdir().unwrap();
    let store = CheckoutStore::load(config.path());
    let plain = tempfile::tempdir().unwrap();
    assert_eq!(store.bind("work", "prj_1", plain.path().to_str().unwrap()).unwrap_err().code, "INVALID_REQUEST");
    assert_eq!(store.bind("work", "prj_1", "relative/path").unwrap_err().code, "INVALID_REQUEST");
    assert_eq!(store.bind("work", "../etc", r.work.to_str().unwrap()).unwrap_err().code, "INVALID_REQUEST");
    let bound = store.bind("work", "prj_1", r.work.join("specs").to_str().unwrap()).unwrap();
    assert_eq!(bound.path.canonicalize().unwrap(), r.work.canonicalize().unwrap());
    // จำไว้ในเครื่องนี้ แยกตาม profile
    let again = CheckoutStore::load(config.path());
    assert_eq!(again.get("work", "prj_1"), Some(bound));
    assert_eq!(again.get("other", "prj_1"), None);
    assert!(again.unbind("work", "prj_1").unwrap());
    assert_eq!(CheckoutStore::load(config.path()).get("work", "prj_1"), None);
}

#[test]
fn edited_files_are_uncommitted_and_listed_with_their_kind_and_staging() {
    let r = repo();
    std::fs::write(r.work.join("specs/a.md"), "# A v2\n").unwrap();
    std::fs::write(r.work.join("specs/new.md"), "# New\n").unwrap();
    std::fs::write(r.work.join("notes.txt"), "staged elsewhere\n").unwrap();
    git(&r.work, &["add", "notes.txt"]);
    let s = status(&r.work, NO_SERVER);
    assert_eq!(s.stage, Stage::Uncommitted);
    assert_eq!(s.branch.as_deref(), Some("feature/refund"));
    let mut files: Vec<(String, &str, bool)> = s.changes.iter().map(|c| (c.path.clone(), c.change, c.staged)).collect();
    files.sort();
    assert_eq!(files, vec![("notes.txt".into(), "added", true), ("specs/a.md".into(), "modified", false), ("specs/new.md".into(), "untracked", false)]);
    // อ่านอย่างเดียว: index และ HEAD ไม่เปลี่ยน
    assert_eq!(git(&r.work, &["diff", "--cached", "--name-only"]), "notes.txt");
}

#[test]
fn a_branch_missing_on_the_remote_is_unpushed_and_the_server_is_not_asked() {
    let r = repo();
    std::fs::write(r.work.join("specs/a.md"), "# A v2\n").unwrap();
    git(&r.work, &["commit", "-qam", "refund"]);
    let local = inspect(&r.work, T).unwrap();
    assert_eq!(local.remote_head, RemoteHead::Missing);
    assert!(!should_ask_server(&local), "an unpublished branch name stays on this machine");
    let s = combine(&local, &NO_SERVER).unwrap();
    assert_eq!((s.stage, s.unpushed), (Stage::Unpushed, Some(1)));
}

#[test]
fn commits_ahead_of_the_remote_branch_are_unpushed() {
    let r = repo();
    git(&r.work, &["push", "-q", "-u", "origin", "feature/refund"]);
    std::fs::write(r.work.join("specs/a.md"), "# A v2\n").unwrap();
    git(&r.work, &["commit", "-qam", "one"]);
    std::fs::write(r.work.join("specs/a.md"), "# A v3\n").unwrap();
    git(&r.work, &["commit", "-qam", "two"]);
    let s = status(&r.work, NO_SERVER);
    assert_eq!((s.stage, s.unpushed, s.behind, s.remote_source), (Stage::Unpushed, Some(2), Some(0), Some("git")));
}

#[test]
fn pushed_needs_the_server_to_confirm_whether_a_merge_request_exists() {
    let r = repo();
    git(&r.work, &["push", "-q", "-u", "origin", "feature/refund"]);
    let head = git(&r.work, &["rev-parse", "HEAD"]);
    // ไม่มีคำตอบจาก server: ยังยืนยันไม่ได้ว่ามี MR หรือไม่
    assert_eq!(status(&r.work, NO_SERVER).stage, Stage::Unverifiable);
    let none = ServerView { spec_project: None, branch: Some(Ok(json!({ "headSha": head, "mergeRequests": [] }))) };
    let s = status(&r.work, none);
    assert_eq!((s.stage, s.unpushed), (Stage::Pushed, Some(0)));
    let with_mr = ServerView {
        spec_project: None,
        branch: Some(Ok(json!({ "headSha": head, "mergeRequests": [{ "iid": 4, "title": "Refund spec", "webUrl": "https://gitlab.example.test/acme/checkout/-/merge_requests/4", "draft": true, "targetBranch": "main" }] }))),
    };
    let s = status(&r.work, with_mr);
    assert_eq!(s.stage, Stage::MergeRequest);
    assert_eq!((s.merge_requests[0].iid, s.merge_requests[0].draft), (4, true));
    let failed = ServerView { spec_project: None, branch: Some(Err("GitLab could not be reached".into())) };
    let s = status(&r.work, failed);
    assert_eq!(s.stage, Stage::Unverifiable);
    assert!(s.notes.iter().any(|n| n.contains("GitLab could not be reached")));
}

#[test]
fn an_unreachable_remote_is_unverifiable_unless_gitlab_confirms_the_same_repository() {
    let r = repo();
    let head = git(&r.work, &["rev-parse", "HEAD"]);
    git(&r.work, &["remote", "set-url", "origin", "https://gitlab.invalid/acme/checkout.git"]);
    let local = inspect(&r.work, T).unwrap();
    assert!(matches!(local.remote_head, RemoteHead::Unverifiable(_)));
    assert_eq!(local.remote_project.as_deref(), Some("acme/checkout"));
    assert!(should_ask_server(&local));
    let s = combine(&local, &NO_SERVER).unwrap();
    assert_eq!(s.stage, Stage::Unverifiable);
    assert!(!s.notes.is_empty());
    // GitLab (ผ่าน server ด้วยสิทธิ์อ่าน) ยืนยัน repo เดียวกันได้
    let confirmed = ServerView { spec_project: Some("Acme/Checkout".into()), branch: Some(Ok(json!({ "headSha": head, "mergeRequests": [] }))) };
    let s = combine(&local, &confirmed).unwrap();
    assert_eq!((s.stage, s.remote_source), (Stage::Pushed, Some("gitlab")));
    let missing = ServerView { spec_project: Some("acme/checkout".into()), branch: Some(Ok(json!({ "headSha": null, "mergeRequests": [] }))) };
    assert_eq!(combine(&local, &missing).unwrap().stage, Stage::Unpushed);
}

#[test]
fn a_checkout_of_another_repository_is_refused() {
    let r = repo();
    git(&r.work, &["remote", "set-url", "origin", "git@gitlab.invalid:acme/other.git"]);
    let local = inspect(&r.work, T).unwrap();
    let err = combine(&local, &ServerView { spec_project: Some("acme/checkout".into()), branch: None }).unwrap_err();
    assert_eq!(err.code, "CHECKOUT_OTHER_REPOSITORY");
}

#[test]
fn remote_commits_not_fetched_here_are_not_guessed() {
    let r = repo();
    git(&r.work, &["push", "-q", "-u", "origin", "feature/refund"]);
    // คนอื่น push เพิ่มเข้า remote
    let other = r._tmp.path().join("other");
    git(r._tmp.path(), &["clone", "-q", "-b", "feature/refund", r.bare.to_str().unwrap(), other.to_str().unwrap()]);
    std::fs::write(other.join("specs/a.md"), "# A other\n").unwrap();
    git(&other, &["commit", "-qam", "other"]);
    git(&other, &["push", "-q", "origin", "feature/refund"]);
    let s = status(&r.work, NO_SERVER);
    assert_eq!(s.stage, Stage::Unverifiable);
    assert!(s.notes.iter().any(|n| n.contains("not fetched")));
    // fetch แล้ว: รู้ว่าตามหลัง 1
    git(&r.work, &["fetch", "-q"]);
    let s = status(&r.work, NO_SERVER);
    assert_eq!((s.unpushed, s.behind), (Some(0), Some(1)));
}

#[test]
fn remote_urls_reduce_to_the_project_path_without_host_or_credentials() {
    assert_eq!(remote_project("https://user:secret@gitlab.example.test/group/sub/proj.git").as_deref(), Some("group/sub/proj"));
    assert_eq!(remote_project("git@gitlab.example.test:group/proj.git").as_deref(), Some("group/proj"));
    assert_eq!(remote_project("ssh://git@gitlab.example.test:2222/group/proj").as_deref(), Some("group/proj"));
    assert_eq!(remote_project("/tmp/remote.git"), None);
}

#[test]
fn the_webview_gets_three_checkout_commands_and_still_no_shell_or_filesystem() {
    let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
    let permissions: Vec<&str> = capability["permissions"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
    for p in ["allow-checkout-bind", "allow-checkout-unbind", "allow-checkout-status"] {
        assert!(permissions.contains(&p), "{p}");
    }
    assert!(permissions.iter().all(|p| !p.starts_with("shell:") && !p.starts_with("fs:") && !p.starts_with("dialog:")));
    let build = include_str!("../build.rs");
    for c in ["\"checkout_bind\"", "\"checkout_unbind\"", "\"checkout_status\""] {
        assert!(build.contains(c), "{c}");
    }
}
