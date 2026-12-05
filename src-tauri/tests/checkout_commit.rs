//! Committing only the files the person confirmed, in real Git repositories: the preview shows diffs and
//! fingerprints, the commit re-checks them, leaves other staged changes alone and never pushes.

use alice_desktop::checkout::{commit_preview, commit_selected, CommitFile, CommitInput, CommitPreview};
use std::path::{Path, PathBuf};
use std::process::Command;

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
    work: PathBuf,
    bare: PathBuf,
}

/// `main` with a.md, b.md and old.md pushed; working on `feature/refund` (also pushed).
fn repo() -> Repo {
    let tmp = tempfile::tempdir().unwrap();
    let bare = tmp.path().join("remote.git");
    let work = tmp.path().join("work");
    std::fs::create_dir_all(work.join("specs")).unwrap();
    git(tmp.path(), &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()]);
    git(&work, &["init", "-q", "-b", "main"]);
    // ผู้ทำ commit มาจาก config ของ repo (เหมือนเครื่องผู้ใช้) ไม่ใช่จาก env ของ test
    git(&work, &["config", "user.name", "Spec Writer"]);
    git(&work, &["config", "user.email", "writer@example.test"]);
    git(&work, &["config", "commit.gpgsign", "false"]);
    for (f, body) in [("specs/a.md", "# A\n"), ("specs/b.md", "# B\n"), ("specs/old.md", "# Old\n")] {
        std::fs::write(work.join(f), body).unwrap();
    }
    git(&work, &["add", "."]);
    git(&work, &["commit", "-q", "-m", "spec"]);
    git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
    git(&work, &["switch", "-q", "-c", "feature/refund"]);
    git(&work, &["push", "-q", "-u", "origin", "main", "feature/refund"]);
    Repo { _tmp: tmp, work, bare }
}

fn confirm(p: &CommitPreview, paths: &[&str], message: &str) -> CommitInput {
    CommitInput {
        message: message.into(),
        branch: p.branch.clone(),
        head_sha: p.head_sha.clone(),
        files: paths
            .iter()
            .map(|path| {
                let f = p.files.iter().find(|f| f.file.path == *path).unwrap_or_else(|| panic!("{path} not in preview"));
                CommitFile { path: f.file.path.clone(), fingerprint: f.fingerprint.clone() }
            })
            .collect(),
    }
}

fn committed_files(work: &Path) -> Vec<String> {
    let mut v: Vec<String> = git(work, &["show", "--name-status", "--format=", "HEAD"]).lines().map(str::to_string).collect();
    v.sort();
    v
}

#[test]
fn the_preview_shows_each_changed_file_with_its_diff_and_fingerprint() {
    let r = repo();
    std::fs::write(r.work.join("specs/a.md"), "# A v2\n").unwrap();
    std::fs::write(r.work.join("specs/new.md"), "# New\n").unwrap();
    std::fs::remove_file(r.work.join("specs/old.md")).unwrap();
    let p = commit_preview(&r.work).unwrap();
    assert_eq!(p.branch, "feature/refund");
    assert_eq!(p.head_sha.as_deref(), Some(git(&r.work, &["rev-parse", "HEAD"]).as_str()));
    let a = p.files.iter().find(|f| f.file.path == "specs/a.md").unwrap();
    assert!(a.diff.contains("-# A") && a.diff.contains("+# A v2"), "{}", a.diff);
    assert_eq!(a.fingerprint.as_deref(), Some(git(&r.work, &["hash-object", "specs/a.md"]).as_str()));
    let new = p.files.iter().find(|f| f.file.path == "specs/new.md").unwrap();
    assert_eq!(new.file.change, "untracked");
    assert!(new.diff.contains("+# New"), "{}", new.diff);
    let old = p.files.iter().find(|f| f.file.path == "specs/old.md").unwrap();
    assert_eq!((old.file.change, old.fingerprint.as_deref()), ("deleted", None));
    // ดูอย่างเดียว: index ไม่เปลี่ยน
    assert_eq!(git(&r.work, &["diff", "--cached", "--name-only"]), "");
}

#[test]
fn only_the_confirmed_files_are_committed_and_other_staged_work_stays_staged_and_nothing_is_pushed() {
    let r = repo();
    let remote_before = git(&r.bare, &["rev-parse", "refs/heads/feature/refund"]);
    std::fs::write(r.work.join("specs/a.md"), "# A v2\n").unwrap();
    std::fs::write(r.work.join("specs/b.md"), "# B v2\n").unwrap();
    std::fs::write(r.work.join("specs/new.md"), "# New\n").unwrap();
    std::fs::write(r.work.join("notes.txt"), "someone else's staged work\n").unwrap();
    git(&r.work, &["add", "notes.txt"]);
    std::fs::remove_file(r.work.join("specs/old.md")).unwrap();
    let p = commit_preview(&r.work).unwrap();
    let done = commit_selected(&r.work, &confirm(&p, &["specs/a.md", "specs/new.md", "specs/old.md"], "  Refund spec\n\nAdds the refund flow  \n")).unwrap();
    assert_eq!(done.commit_sha, git(&r.work, &["rev-parse", "HEAD"]));
    assert_eq!(committed_files(&r.work), vec!["A\tspecs/new.md", "D\tspecs/old.md", "M\tspecs/a.md"]);
    assert_eq!(git(&r.work, &["log", "-1", "--format=%B"]), "Refund spec\n\nAdds the refund flow");
    assert_eq!(git(&r.work, &["log", "-1", "--format=%an <%ae>"]), "Spec Writer <writer@example.test>");
    assert_eq!(git(&r.work, &["rev-parse", "HEAD~1"]), p.head_sha.clone().unwrap());
    // ไฟล์ที่ไม่ได้เลือกยังค้างอยู่เหมือนเดิม: notes.txt ยัง staged, b.md ยังไม่ staged
    assert_eq!(git(&r.work, &["diff", "--cached", "--name-only"]), "notes.txt");
    assert_eq!(git(&r.work, &["diff", "--name-only"]), "specs/b.md");
    // ไม่ push
    assert_eq!(git(&r.bare, &["rev-parse", "refs/heads/feature/refund"]), remote_before);
}

#[test]
fn a_message_files_and_a_branch_are_required() {
    let r = repo();
    std::fs::write(r.work.join("specs/a.md"), "# A v2\n").unwrap();
    let p = commit_preview(&r.work).unwrap();
    assert_eq!(commit_selected(&r.work, &confirm(&p, &["specs/a.md"], "   \n")).unwrap_err().code, "INVALID_REQUEST");
    assert_eq!(commit_selected(&r.work, &confirm(&p, &[], "Refund")).unwrap_err().code, "INVALID_REQUEST");
    let head = git(&r.work, &["rev-parse", "HEAD"]);
    git(&r.work, &["switch", "-q", "--detach"]);
    assert_eq!(commit_preview(&r.work).unwrap_err().code, "CHECKOUT_DETACHED");
    assert_eq!(git(&r.work, &["rev-parse", "HEAD"]), head);
}

#[test]
fn anything_that_changed_after_the_review_must_be_confirmed_again() {
    let r = repo();
    std::fs::write(r.work.join("specs/a.md"), "# A v2\n").unwrap();
    let p = commit_preview(&r.work).unwrap();
    let head = git(&r.work, &["rev-parse", "HEAD"]);

    // เนื้อหาเปลี่ยนหลังดู
    std::fs::write(r.work.join("specs/a.md"), "# A v3\n").unwrap();
    let e = commit_selected(&r.work, &confirm(&p, &["specs/a.md"], "Refund")).unwrap_err();
    assert_eq!(e.code, "CHECKOUT_CHANGED");
    assert!(e.message.contains("specs/a.md"));
    assert_eq!(git(&r.work, &["rev-parse", "HEAD"]), head);

    // มี commit ใหม่เข้ามา
    let p = commit_preview(&r.work).unwrap();
    std::fs::write(r.work.join("specs/b.md"), "# B v2\n").unwrap();
    git(&r.work, &["commit", "-q", "-m", "elsewhere", "--", "specs/b.md"]);
    assert_eq!(commit_selected(&r.work, &confirm(&p, &["specs/a.md"], "Refund")).unwrap_err().code, "CHECKOUT_CHANGED");

    // เปลี่ยน branch
    let p = commit_preview(&r.work).unwrap();
    git(&r.work, &["switch", "-q", "-c", "other"]);
    assert_eq!(commit_selected(&r.work, &confirm(&p, &["specs/a.md"], "Refund")).unwrap_err().code, "CHECKOUT_CHANGED");

    // ไฟล์ที่ไม่ได้อยู่ในรายการเปลี่ยนแปลง
    let mut input = confirm(&commit_preview(&r.work).unwrap(), &["specs/a.md"], "Refund");
    input.files[0].path = "specs/b.md".into();
    assert_eq!(commit_selected(&r.work, &input).unwrap_err().code, "CHECKOUT_CHANGED");
}

#[test]
fn a_rejected_commit_changes_nothing_and_new_files_go_back_to_untracked() {
    let r = repo();
    let hooks = r.work.join(".git/hooks");
    std::fs::write(hooks.join("pre-commit"), "#!/bin/sh\necho 'spec lint failed' >&2\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(hooks.join("pre-commit"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::write(r.work.join("specs/new.md"), "# New\n").unwrap();
    let p = commit_preview(&r.work).unwrap();
    let head = git(&r.work, &["rev-parse", "HEAD"]);
    let e = commit_selected(&r.work, &confirm(&p, &["specs/new.md"], "Refund")).unwrap_err();
    assert_eq!(e.code, "COMMIT_FAILED");
    assert!(e.message.contains("spec lint failed"), "{}", e.message);
    assert_eq!(git(&r.work, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&r.work, &["status", "--porcelain"]), "?? specs/new.md");
}

#[test]
fn a_staged_rename_commits_both_sides() {
    let r = repo();
    git(&r.work, &["mv", "specs/old.md", "specs/renamed.md"]);
    let p = commit_preview(&r.work).unwrap();
    let f = p.files.iter().find(|f| f.file.path == "specs/renamed.md").unwrap();
    assert_eq!((f.file.change, f.file.previous_path.as_deref()), ("renamed", Some("specs/old.md")));
    commit_selected(&r.work, &confirm(&p, &["specs/renamed.md"], "Rename")).unwrap();
    assert_eq!(git(&r.work, &["show", "-M", "--name-status", "--format=", "HEAD"]), "R100\tspecs/old.md\tspecs/renamed.md");
    assert_eq!(git(&r.work, &["status", "--porcelain"]), "");
}

#[test]
fn the_webview_gets_the_two_commit_commands_and_still_no_shell() {
    let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
    let permissions: Vec<&str> = capability["permissions"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
    for p in ["allow-checkout-commit-preview", "allow-checkout-commit"] {
        assert!(permissions.contains(&p), "{p}");
    }
    assert!(permissions.iter().all(|p| !p.starts_with("shell:") && !p.starts_with("fs:")));
    let build = include_str!("../build.rs");
    assert!(build.contains("\"checkout_commit_preview\"") && build.contains("\"checkout_commit\""));
}
