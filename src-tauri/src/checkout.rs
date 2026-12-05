//! Local checkouts of a project's spec repository, and their state checked against the real Git data.
//!
//! The person binds a folder on this Mac to an Alice project. The binding stays in this machine's config
//! directory and is never sent to the server. Status is read from Git itself with fixed commands (no
//! shell, no prompts):
//! - files that differ from HEAD (not committed);
//! - commits on HEAD that the remote branch lacks (not pushed);
//! - the remote branch head from `git ls-remote`, falling back to GitLab through the Alice server;
//! - open merge requests from that branch, which the server reads from GitLab read-only.
//!
//! Only the branch name goes to the server, never paths, file names or diffs. When the remote cannot be
//! checked, the status says so (`unverifiable`) instead of guessing from the branch name.

use crate::error::{NativeError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const REMOTE_TIMEOUT: Duration = Duration::from_secs(15);
const LOCAL_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_LISTED_FILES: usize = 500;

// ---------- bindings (this machine only) ----------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutBinding {
    pub profile: String,
    pub project_id: String,
    pub path: PathBuf,
}

/// Bindings of `(profile, project)` to a folder, saved as `checkouts.json` in the config directory.
pub struct CheckoutStore {
    file: PathBuf,
    items: Mutex<Vec<CheckoutBinding>>,
}

impl CheckoutStore {
    pub fn load(config_dir: &Path) -> Self {
        let file = config_dir.join("checkouts.json");
        let items = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file, items: Mutex::new(items) }
    }

    pub fn get(&self, profile: &str, project_id: &str) -> Option<CheckoutBinding> {
        self.items.lock().unwrap().iter().find(|b| b.profile == profile && b.project_id == project_id).cloned()
    }

    /// Binds a folder after checking it is the top of a Git work tree; returns the bound top folder.
    pub fn bind(&self, profile: &str, project_id: &str, folder: &str) -> Result<CheckoutBinding> {
        validate_project_id(project_id)?;
        let top = work_tree_top(Path::new(folder.trim()))?;
        let binding = CheckoutBinding { profile: profile.to_string(), project_id: project_id.to_string(), path: top };
        let mut items = self.items.lock().unwrap();
        items.retain(|b| !(b.profile == profile && b.project_id == project_id));
        items.push(binding.clone());
        self.save(&items)?;
        Ok(binding)
    }

    pub fn unbind(&self, profile: &str, project_id: &str) -> Result<bool> {
        let mut items = self.items.lock().unwrap();
        let before = items.len();
        items.retain(|b| !(b.profile == profile && b.project_id == project_id));
        let removed = items.len() != before;
        if removed {
            self.save(&items)?;
        }
        Ok(removed)
    }

    fn save(&self, items: &[CheckoutBinding]) -> Result<()> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|_| NativeError::new("STORAGE_ERROR", "Could not save the checkout binding"))?;
        }
        let tmp = self.file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(items).unwrap()).and_then(|_| std::fs::rename(&tmp, &self.file)).map_err(|_| NativeError::new("STORAGE_ERROR", "Could not save the checkout binding"))
    }
}

fn validate_project_id(id: &str) -> Result<()> {
    if id.starts_with("prj_") && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        Ok(())
    } else {
        Err(NativeError::invalid("Not a project id"))
    }
}

// ---------- reading Git ----------

/// Runs git with fixed arguments in `dir`: no shell, no terminal prompts, no optional locks, bounded time.
fn git(dir: &Path, args: &[&str], timeout: Duration) -> std::result::Result<String, String> {
    git_ok(dir, args, timeout, &[0])
}

/// Like `git`, accepting the listed exit codes as success (`git diff --no-index` exits 1 on a difference).
fn git_ok(dir: &Path, args: &[&str], timeout: Duration, ok: &[i32]) -> std::result::Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(args);
    cmd.env("GIT_TERMINAL_PROMPT", "0").env("GIT_OPTIONAL_LOCKS", "0").env("LC_ALL", "C").env_remove("GIT_DIR").env_remove("GIT_WORK_TREE");
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        // ssh ห้ามถามรหัสผ่านหรือยืนยัน host — ถามไม่ได้ก็ถือว่าตรวจไม่ได้
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| "Git is not installed or could not start".to_string())?;
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let out = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = stdout.read_to_end(&mut s);
        s
    });
    let err = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = stderr.read_to_end(&mut s);
        s
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Git did not answer in time".to_string());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => return Err("Git could not be run".to_string()),
        }
    };
    let out = String::from_utf8_lossy(&out.join().unwrap_or_default()).into_owned();
    let err = String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned();
    if status.code().is_some_and(|c| ok.contains(&c)) {
        Ok(out)
    } else {
        Err(err.lines().find(|l| !l.trim().is_empty()).unwrap_or("Git failed").trim().to_string())
    }
}

fn work_tree_top(folder: &Path) -> Result<PathBuf> {
    if !folder.is_absolute() {
        return Err(NativeError::invalid("Choose the checkout folder by its full path"));
    }
    if !folder.is_dir() {
        return Err(NativeError::invalid("That folder does not exist"));
    }
    let top = git(folder, &["rev-parse", "--show-toplevel"], LOCAL_TIMEOUT).map_err(|_| NativeError::invalid("That folder is not a Git checkout"))?;
    Ok(PathBuf::from(top.trim()))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub path: String,
    /// `modified`, `added`, `deleted`, `renamed`, `untracked` or `conflicted`.
    pub change: &'static str,
    /// Already in the index (staged) — Commit later records only files the person picks.
    pub staged: bool,
    /// The old path of a renamed file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
}

/// What `git ls-remote` said about the branch on its remote.
#[derive(Debug, Clone, PartialEq)]
pub enum RemoteHead {
    At(String),
    Missing,
    Unverifiable(String),
}

/// The checkout as Git reports it now, before asking the server anything.
#[derive(Debug, Clone)]
pub struct LocalCheckout {
    pub path: PathBuf,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub changes: Vec<ChangedFile>,
    pub remote_name: Option<String>,
    /// `group/project` from the remote URL; credentials and host are never kept.
    pub remote_project: Option<String>,
    pub remote_head: RemoteHead,
}

fn parse_status(raw: &str) -> Vec<ChangedFile> {
    let mut out = Vec::new();
    let mut parts = raw.split('\0').filter(|p| !p.is_empty());
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let (x, y) = (entry.as_bytes()[0] as char, entry.as_bytes()[1] as char);
        let path = entry[3..].to_string();
        let previous_path = if x == 'R' || x == 'C' { parts.next().map(str::to_string) } else { None }; // ชื่อเดิมของไฟล์ที่ rename
        let change = match (x, y) {
            ('?', '?') => "untracked",
            ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D') => "conflicted",
            ('R', _) | (_, 'R') => "renamed",
            ('A', _) => "added",
            ('D', _) | (_, 'D') => "deleted",
            _ => "modified",
        };
        out.push(ChangedFile { path, change, staged: x != ' ' && x != '?', previous_path });
    }
    out
}

/// `group/sub/project` from an https, ssh or scp-like remote URL; None for local paths.
pub fn remote_project(url: &str) -> Option<String> {
    let url = url.trim();
    let path = if let Some(rest) = url.split_once("://").map(|(_, r)| r) {
        rest.split_once('/')?.1.to_string()
    } else if let Some((host, path)) = url.split_once(':') {
        if host.contains('/') || host.is_empty() {
            return None;
        }
        path.to_string()
    } else {
        return None;
    };
    let path = path.trim_matches('/').trim_end_matches(".git").trim_matches('/');
    (!path.is_empty() && !path.starts_with('~')).then(|| path.to_string())
}

/// The checkout without asking any remote.
pub fn inspect_local(folder: &Path) -> Result<LocalCheckout> {
    inspect_with(folder, None)
}

/// Reads the checkout's state from Git. Only the remote check touches the network.
pub fn inspect(folder: &Path, remote_timeout: Duration) -> Result<LocalCheckout> {
    inspect_with(folder, Some(remote_timeout))
}

fn inspect_with(folder: &Path, remote_timeout: Option<Duration>) -> Result<LocalCheckout> {
    let path = work_tree_top(folder).map_err(|_| NativeError::new("CHECKOUT_MISSING", "The bound folder is no longer a Git checkout; bind it again"))?;
    let local = |args: &[&str]| git(&path, args, LOCAL_TIMEOUT);
    let branch = local(&["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let head = local(&["rev-parse", "--verify", "--quiet", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let status = local(&["status", "--porcelain=v1", "-z", "--untracked-files=all"]).map_err(|_| NativeError::new("CHECKOUT_ERROR", "Git could not read the checkout's files"))?;
    let changes = parse_status(&status);
    let remote_name = branch
        .as_deref()
        .and_then(|b| local(&["config", "--get", &format!("branch.{b}.remote")]).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s != ".")
        .or_else(|| local(&["remote", "get-url", "origin"]).ok().map(|_| "origin".to_string()));
    let remote_project = remote_name.as_deref().and_then(|r| local(&["remote", "get-url", r]).ok()).and_then(|u| remote_project(&u));
    let remote_head = match (&branch, &remote_name) {
        (None, _) => RemoteHead::Unverifiable("HEAD is not on a branch".to_string()),
        (_, None) => RemoteHead::Unverifiable("The checkout has no remote".to_string()),
        _ if remote_timeout.is_none() => RemoteHead::Unverifiable("Not checked".to_string()),
        (Some(b), Some(r)) => match git(&path, &["ls-remote", "--heads", "--", r, &format!("refs/heads/{b}")], remote_timeout.unwrap()) {
            Ok(out) => {
                let wanted = format!("refs/heads/{b}");
                match out.lines().filter_map(|l| l.split_once('\t')).find(|(_, name)| *name == wanted) {
                    Some((sha, _)) => RemoteHead::At(sha.trim().to_string()),
                    None => RemoteHead::Missing,
                }
            }
            Err(_) => RemoteHead::Unverifiable("The remote could not be reached with this Mac's Git credentials".to_string()),
        },
    };
    Ok(LocalCheckout { path, branch, head, changes, remote_name, remote_project, remote_head })
}

/// Commits on HEAD the remote head lacks, and the reverse; None when the remote commit is not here.
fn divergence(path: &Path, remote: &str) -> Option<(u64, u64)> {
    git(path, &["cat-file", "-e", &format!("{remote}^{{commit}}")], LOCAL_TIMEOUT).ok()?;
    let out = git(path, &["rev-list", "--left-right", "--count", &format!("HEAD...{remote}")], LOCAL_TIMEOUT).ok()?;
    let mut n = out.split_whitespace().filter_map(|v| v.parse::<u64>().ok());
    Some((n.next()?, n.next()?))
}

fn unpushed_count(path: &Path, remote_name: &str) -> Option<u64> {
    git(path, &["rev-list", "--count", "HEAD", "--not", &format!("--remotes={remote_name}")], LOCAL_TIMEOUT).ok().and_then(|s| s.trim().parse().ok())
}

// ---------- combining with the server's view ----------

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MergeRequestRef {
    pub iid: u64,
    pub title: String,
    pub web_url: String,
    pub draft: bool,
    pub target_branch: String,
}

/// The checkout's stage, most urgent first:
/// `uncommitted` → `unpushed` → `pushed` (no MR) → `merge_request`; `unverifiable` when the remote or
/// the merge requests could not be checked.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Uncommitted,
    Unpushed,
    Pushed,
    MergeRequest,
    Unverifiable,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutStatus {
    pub path: String,
    pub branch: Option<String>,
    pub head_sha: Option<String>,
    pub remote: Option<String>,
    pub remote_project: Option<String>,
    /// The bound GitLab project, when the person can read the project's spec.
    pub spec_project: Option<String>,
    pub stage: Stage,
    /// Files that differ from HEAD (first 500), shown only here and never sent to the server.
    pub changes: Vec<ChangedFile>,
    pub changes_total: usize,
    /// Commits on HEAD not on the remote branch (None when unknown).
    pub unpushed: Option<u64>,
    /// Commits on the remote branch that this checkout has not fetched (None when unknown).
    pub behind: Option<u64>,
    pub remote_head_sha: Option<String>,
    /// Where the remote head came from: `git` (this Mac) or `gitlab` (through the Alice server).
    pub remote_source: Option<&'static str>,
    pub merge_requests: Vec<MergeRequestRef>,
    /// Why something could not be checked; empty when everything was confirmed.
    pub notes: Vec<String>,
}

/// What the server said: the binding (`/spec-binding`) and, when asked, the branch (`/spec/branch`).
pub struct ServerView {
    pub spec_project: Option<String>,
    pub branch: Option<std::result::Result<Value, String>>,
}

/// Open merge requests from the server's `/spec/branch` answer.
pub fn merge_requests_from(v: &Value) -> Vec<MergeRequestRef> {
    v["mergeRequests"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|mr| MergeRequestRef {
            iid: mr["iid"].as_u64().unwrap_or_default(),
            title: mr["title"].as_str().unwrap_or_default().to_string(),
            web_url: mr["webUrl"].as_str().unwrap_or_default().to_string(),
            draft: mr["draft"].as_bool().unwrap_or(false),
            target_branch: mr["targetBranch"].as_str().unwrap_or_default().to_string(),
        })
        .collect()
}

/// Whether to ask the server about this branch: only when it may exist on GitLab.
pub fn should_ask_server(local: &LocalCheckout) -> bool {
    local.branch.is_some() && !matches!(local.remote_head, RemoteHead::Missing)
}

fn same_project(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// Decides the stage from Git's answer and the server's, never from names alone.
pub fn combine(local: &LocalCheckout, server: &ServerView) -> Result<CheckoutStatus> {
    if let (Some(remote), Some(spec)) = (&local.remote_project, &server.spec_project) {
        if !same_project(remote, spec) {
            return Err(NativeError::new("CHECKOUT_OTHER_REPOSITORY", format!("This checkout pushes to {remote}, but the project's spec lives in {spec}")));
        }
    }
    let mut notes = Vec::new();
    let mut merge_requests = Vec::new();
    let mut gitlab_head: Option<Option<String>> = None;
    let mut mr_checked = false;
    match &server.branch {
        Some(Ok(v)) => {
            gitlab_head = Some(v["headSha"].as_str().map(str::to_string));
            mr_checked = true;
            merge_requests = merge_requests_from(v);
        }
        Some(Err(message)) => notes.push(format!("Merge requests could not be checked: {message}")),
        None => {}
    }
    let mut remote_source = None;
    let remote_head: Option<RemoteHead> = match &local.remote_head {
        RemoteHead::Unverifiable(why) => match (&gitlab_head, local.remote_project.is_some() && server.spec_project.is_some()) {
            // GitLab ผ่าน server ยืนยันแทนได้ เมื่อ remote ของเครื่องคือ repo เดียวกับที่ผูกไว้
            (Some(Some(sha)), true) => {
                remote_source = Some("gitlab");
                Some(RemoteHead::At(sha.clone()))
            }
            (Some(None), true) => {
                remote_source = Some("gitlab");
                Some(RemoteHead::Missing)
            }
            _ => {
                notes.push(why.clone());
                None
            }
        },
        other => {
            remote_source = Some("git");
            Some(other.clone())
        }
    };
    let (mut unpushed, mut behind) = (None, None);
    let mut remote_head_sha = None;
    let mut pushed = None::<bool>;
    if let (Some(rh), Some(head)) = (&remote_head, &local.head) {
        match rh {
            RemoteHead::At(sha) => {
                remote_head_sha = Some(sha.clone());
                if sha == head {
                    (unpushed, behind, pushed) = (Some(0), Some(0), Some(true));
                } else if let Some((ahead, back)) = divergence(&local.path, sha) {
                    (unpushed, behind, pushed) = (Some(ahead), Some(back), Some(ahead == 0));
                } else {
                    notes.push("The remote branch has commits this checkout has not fetched".to_string());
                }
            }
            RemoteHead::Missing => {
                unpushed = local.remote_name.as_deref().and_then(|r| unpushed_count(&local.path, r));
                pushed = Some(false);
            }
            RemoteHead::Unverifiable(_) => {}
        }
    } else if local.head.is_none() {
        notes.push("The branch has no commits yet".to_string());
    }
    let stage = if !local.changes.is_empty() {
        Stage::Uncommitted
    } else if pushed == Some(false) {
        Stage::Unpushed
    } else if pushed == Some(true) && !merge_requests.is_empty() {
        Stage::MergeRequest
    } else if pushed == Some(true) && mr_checked {
        Stage::Pushed
    } else {
        Stage::Unverifiable
    };
    let changes_total = local.changes.len();
    Ok(CheckoutStatus {
        path: local.path.display().to_string(),
        branch: local.branch.clone(),
        head_sha: local.head.clone(),
        remote: local.remote_name.clone(),
        remote_project: local.remote_project.clone(),
        spec_project: server.spec_project.clone(),
        stage,
        changes: local.changes.iter().take(MAX_LISTED_FILES).cloned().collect(),
        changes_total,
        unpushed,
        behind,
        remote_head_sha,
        remote_source,
        merge_requests,
        notes,
    })
}

// ---------- Commit only the files the person confirmed ----------

const MAX_DIFF_BYTES: usize = 200_000;
const MAX_MESSAGE_CHARS: usize = 10_000;

/// One file in the commit preview: its diff against HEAD and a fingerprint of the content now.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewFile {
    #[serde(flatten)]
    pub file: ChangedFile,
    /// `git hash-object` of the file now; None when it is deleted.
    pub fingerprint: Option<String>,
    pub diff: String,
    pub diff_truncated: bool,
}

/// What a commit would record, shown before the person confirms. Nothing here leaves the Mac.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitPreview {
    pub path: String,
    pub branch: String,
    pub head_sha: Option<String>,
    pub remote_project: Option<String>,
    pub files: Vec<PreviewFile>,
    /// Files that can't be committed from here (conflicts), listed so nothing is silently left out.
    pub blocked: Vec<ChangedFile>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFile {
    pub path: String,
    pub fingerprint: Option<String>,
}

/// The person's confirmation: exactly what they saw.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInput {
    pub message: String,
    pub branch: String,
    pub head_sha: Option<String>,
    pub files: Vec<CommitFile>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub commit_sha: String,
    pub branch: String,
    pub files: Vec<String>,
}

fn fingerprint(top: &Path, rel: &str) -> std::result::Result<Option<String>, String> {
    if std::fs::symlink_metadata(top.join(rel)).is_err() {
        return Ok(None);
    }
    git(top, &["hash-object", "--", rel], LOCAL_TIMEOUT).map(|s| Some(s.trim().to_string()))
}

fn file_diff(top: &Path, f: &ChangedFile) -> (String, bool) {
    let out = if f.change == "untracked" {
        git_ok(top, &["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", &f.path], LOCAL_TIMEOUT, &[0, 1])
    } else {
        let mut args = vec!["diff", "--no-color", "--no-ext-diff", "-M", "HEAD", "--"];
        if let Some(prev) = &f.previous_path {
            args.push(prev);
        }
        args.push(&f.path);
        git(top, &args, LOCAL_TIMEOUT)
    };
    let mut diff = out.unwrap_or_else(|e| format!("(the diff could not be shown: {e})"));
    if diff.len() > MAX_DIFF_BYTES {
        let mut cut = MAX_DIFF_BYTES;
        while !diff.is_char_boundary(cut) {
            cut -= 1;
        }
        diff.truncate(cut);
        return (diff, true);
    }
    (diff, false)
}

/// The files that differ from HEAD with their diffs and fingerprints. Reads only.
pub fn commit_preview(folder: &Path) -> Result<CommitPreview> {
    let local = inspect_local(folder)?;
    let branch = local.branch.clone().ok_or_else(|| NativeError::new("CHECKOUT_DETACHED", "Switch to a branch before committing"))?;
    let (blocked, files): (Vec<_>, Vec<_>) = local.changes.into_iter().partition(|c| c.change == "conflicted");
    let mut out = Vec::new();
    for f in files.into_iter().take(MAX_LISTED_FILES) {
        let fp = fingerprint(&local.path, &f.path).map_err(|_| NativeError::new("CHECKOUT_ERROR", "Git could not read a changed file"))?;
        let (diff, diff_truncated) = file_diff(&local.path, &f);
        out.push(PreviewFile { file: f, fingerprint: fp, diff, diff_truncated });
    }
    Ok(CommitPreview { path: local.path.display().to_string(), branch, head_sha: local.head, remote_project: local.remote_project, files: out, blocked })
}

/// Commits exactly the confirmed files after checking that nothing changed since the preview.
/// Other staged changes stay staged and out of the commit; nothing is pushed.
pub fn commit_selected(folder: &Path, input: &CommitInput) -> Result<CommitResult> {
    let message = input.message.trim();
    if message.is_empty() {
        return Err(NativeError::invalid("Write a commit message"));
    }
    if message.chars().count() > MAX_MESSAGE_CHARS || message.contains('\0') {
        return Err(NativeError::invalid("The commit message is too long or has a NUL character"));
    }
    if input.files.is_empty() {
        return Err(NativeError::invalid("Choose at least one file to commit"));
    }
    let local = inspect_local(folder)?;
    let changed = |why: &str| NativeError::new("CHECKOUT_CHANGED", format!("{why}. Review the files again and confirm."));
    if local.branch.as_deref() != Some(input.branch.as_str()) {
        return Err(changed("The checkout is on another branch now"));
    }
    if local.head != input.head_sha {
        return Err(changed("New commits arrived on this branch"));
    }
    let mut paths: Vec<String> = Vec::new();
    let mut untracked: Vec<String> = Vec::new();
    for f in &input.files {
        let now = local.changes.iter().find(|c| c.path == f.path).ok_or_else(|| changed(&format!("{} no longer has changes", f.path)))?;
        if now.change == "conflicted" {
            return Err(NativeError::invalid(format!("{} has a merge conflict; resolve it first", f.path)));
        }
        let fp = fingerprint(&local.path, &f.path).map_err(|_| NativeError::new("CHECKOUT_ERROR", "Git could not read a changed file"))?;
        if fp != f.fingerprint {
            return Err(changed(&format!("{} changed after you reviewed it", f.path)));
        }
        if paths.contains(&f.path) {
            continue;
        }
        if now.change == "untracked" {
            untracked.push(f.path.clone());
        }
        if let Some(prev) = &now.previous_path {
            paths.push(prev.clone());
        }
        paths.push(f.path.clone());
    }
    let top = &local.path;
    let fail = |e: String| NativeError::new("COMMIT_FAILED", format!("Git did not make the commit: {e}"));
    if !untracked.is_empty() {
        // ไฟล์ใหม่ต้องเป็นที่รู้จักของ index ก่อน `commit --only` จะรับได้ (intent-to-add ไม่ใส่เนื้อหา)
        let mut args = vec!["add", "--intent-to-add", "--"];
        args.extend(untracked.iter().map(String::as_str));
        git(top, &args, LOCAL_TIMEOUT).map_err(fail)?;
    }
    // --only: บันทึกเนื้อหาใน working tree ของไฟล์ที่เลือกเท่านั้น ไม่รวม staged change ของไฟล์อื่น; hook ของ repo ยังทำงานตามปกติ
    let mut args = vec!["commit", "--only", "--no-edit", "--cleanup=whitespace", "-m", message, "--"];
    args.extend(paths.iter().map(String::as_str));
    if let Err(e) = git(top, &args, Duration::from_secs(120)) {
        if !untracked.is_empty() {
            let mut undo = vec!["rm", "--cached", "--quiet", "--"];
            undo.extend(untracked.iter().map(String::as_str));
            let _ = git(top, &undo, LOCAL_TIMEOUT);
        }
        return Err(fail(e));
    }
    let sha = git(top, &["rev-parse", "HEAD"], LOCAL_TIMEOUT).map_err(fail)?.trim().to_string();
    Ok(CommitResult { commit_sha: sha, branch: input.branch.clone(), files: input.files.iter().map(|f| f.path.clone()).collect() })
}

// ---------- Publish for review: push and open (or reuse) a Draft MR ----------

const MAX_LISTED_COMMITS: usize = 200;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingCommit {
    pub sha: String,
    pub subject: String,
    pub author: String,
    pub date: String,
}

/// Everything a push would publish, shown before the person confirms.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PublishPreview {
    pub path: String,
    pub remote: String,
    pub remote_project: Option<String>,
    pub branch: String,
    pub head_sha: String,
    /// The branch on the remote now; None when it is not there yet.
    pub remote_head_sha: Option<String>,
    /// Every commit the push adds to the remote branch, newest first (first 200).
    pub commits: Vec<OutgoingCommit>,
    pub commits_total: usize,
    /// Filled in by the core from GitLab: the default branch a new MR targets.
    pub target_branch: Option<String>,
    /// Filled in by the core from GitLab: an open MR from this branch, reused as it is.
    pub merge_request: Option<MergeRequestRef>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishInput {
    pub branch: String,
    pub head_sha: String,
    pub remote_head_sha: Option<String>,
    pub target_branch: String,
    pub title: Option<String>,
    pub description: Option<String>,
}

/// What a person may see from Git without leaking credentials: URLs lose their user and password.
pub fn redact(text: &str) -> String {
    text.split(' ')
        .map(|w| match (w.find("://"), w.find('@')) {
            (Some(s), Some(at)) if at > s => format!("{}{}", &w[..s + 3], &w[at + 1..]),
            _ => w.to_string(),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn remote_url(top: &Path, remote: &str) -> Option<String> {
    git(top, &["remote", "get-url", remote], LOCAL_TIMEOUT).ok().map(|s| s.trim().to_string())
}

/// The commits and remote state a push of HEAD would publish. Asks the remote; never fetches or writes.
pub fn publish_preview(folder: &Path, remote_timeout: Duration) -> Result<PublishPreview> {
    let local = inspect(folder, remote_timeout)?;
    let branch = local.branch.clone().ok_or_else(|| NativeError::new("CHECKOUT_DETACHED", "Switch to a branch before publishing"))?;
    let head = local.head.clone().ok_or_else(|| NativeError::invalid("The branch has no commits to publish"))?;
    let remote = local.remote_name.clone().ok_or_else(|| NativeError::new("CHECKOUT_NO_REMOTE", "The checkout has no remote to publish to"))?;
    let top = &local.path;
    let (remote_head, range): (Option<String>, Vec<String>) = match &local.remote_head {
        RemoteHead::Unverifiable(why) => return Err(NativeError::new("REMOTE_UNVERIFIABLE", format!("The remote could not be checked, so nothing can be published: {why}"))),
        RemoteHead::Missing => (None, vec![head.clone(), "--not".into(), format!("--remotes={remote}")]),
        RemoteHead::At(sha) => {
            match divergence(top, sha) {
                None => return Err(NativeError::new("REMOTE_AHEAD", "The remote branch has commits this checkout has not fetched. Pull them first; Alice never force-pushes.")),
                Some((_, behind)) if behind > 0 => return Err(NativeError::new("REMOTE_AHEAD", "The remote branch has commits this checkout does not. Pull them first; Alice never force-pushes.")),
                Some((0, _)) => return Err(NativeError::new("NOTHING_TO_PUBLISH", "Every commit is already on the remote branch")),
                _ => {}
            }
            (Some(sha.clone()), vec![format!("{sha}..{head}")])
        }
    };
    let mut args: Vec<&str> = vec!["log", "--format=%H%x1f%s%x1f%an%x1f%aI"];
    args.extend(range.iter().map(String::as_str));
    let log = git(top, &args, LOCAL_TIMEOUT).map_err(|_| NativeError::new("CHECKOUT_ERROR", "Git could not list the commits to publish"))?;
    let all: Vec<OutgoingCommit> = log
        .lines()
        .filter_map(|l| {
            let mut p = l.split('\u{1f}');
            Some(OutgoingCommit { sha: p.next()?.into(), subject: p.next()?.into(), author: p.next()?.into(), date: p.next()?.into() })
        })
        .collect();
    if all.is_empty() {
        return Err(NativeError::new("NOTHING_TO_PUBLISH", "Every commit is already on the remote"));
    }
    Ok(PublishPreview {
        path: top.display().to_string(),
        remote,
        remote_project: local.remote_project,
        branch,
        head_sha: head,
        remote_head_sha: remote_head,
        commits_total: all.len(),
        commits: all.into_iter().take(MAX_LISTED_COMMITS).collect(),
        target_branch: None,
        merge_request: None,
    })
}

/// GitLab's page for opening a merge request by hand, prefilled; used when the push went through but the
/// merge request did not open. None when the remote is not a web host.
pub fn new_merge_request_url(remote_url: &str, project: &str, branch: &str, target: &str, title: &str, description: &str) -> Option<String> {
    let u = remote_url.trim();
    let host = if let Some((scheme, rest)) = u.split_once("://") {
        let authority = rest.split('/').next()?;
        let host = authority.rsplit('@').next()?;
        let host = if scheme.starts_with("http") { host.to_string() } else { host.split(':').next()?.to_string() };
        host
    } else {
        let (userhost, _) = u.split_once(':')?;
        userhost.rsplit('@').next()?.to_string()
    };
    if host.is_empty() || host.contains('/') {
        return None;
    }
    let mut url = url::Url::parse(&format!("https://{host}/{project}/-/merge_requests/new")).ok()?;
    url.query_pairs_mut()
        .append_pair("merge_request[source_branch]", branch)
        .append_pair("merge_request[target_branch]", target)
        .append_pair("merge_request[title]", &format!("Draft: {title}"))
        .append_pair("merge_request[description]", description);
    Some(url.to_string())
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PushOutcome {
    pub branch: String,
    pub pushed_sha: String,
    /// Whether this push asked GitLab to open a Draft MR (false when one already existed).
    pub requested_merge_request: bool,
}

/// Pushes the reviewed HEAD after checking that the branch, HEAD and the remote branch are what the person
/// saw. Fast-forward only (no force). Asks GitLab to open a Draft MR only when `existing_mr` is false.
pub fn publish(folder: &Path, input: &PublishInput, existing_mr: bool, remote_timeout: Duration) -> Result<PushOutcome> {
    let title = input.title.as_deref().map(str::trim).unwrap_or("");
    let description = input.description.as_deref().map(str::trim).unwrap_or("");
    if !existing_mr && (title.is_empty() || description.is_empty()) {
        return Err(NativeError::invalid("A new merge request needs a title and a description"));
    }
    if title.chars().count() > 255 || description.chars().count() > 20_000 || title.contains('\0') || description.contains('\0') {
        return Err(NativeError::invalid("The title or description is too long"));
    }
    if input.target_branch.trim().is_empty() || input.target_branch.contains(char::is_whitespace) || input.target_branch.starts_with('-') {
        return Err(NativeError::invalid("Choose the branch the merge request targets"));
    }
    let local = inspect(folder, remote_timeout)?;
    let changed = |why: &str| NativeError::new("CHECKOUT_CHANGED", format!("{why}. Review what will be published and confirm again."));
    if local.branch.as_deref() != Some(input.branch.as_str()) {
        return Err(changed("The checkout is on another branch now"));
    }
    if local.head.as_deref() != Some(input.head_sha.as_str()) {
        return Err(changed("The branch has new commits"));
    }
    let now = match &local.remote_head {
        RemoteHead::At(s) => Some(s.clone()),
        RemoteHead::Missing => None,
        RemoteHead::Unverifiable(why) => return Err(NativeError::new("REMOTE_UNVERIFIABLE", format!("The remote could not be checked, so nothing was pushed: {why}"))),
    };
    if now != input.remote_head_sha {
        return Err(changed("The remote branch moved"));
    }
    let remote = local.remote_name.clone().ok_or_else(|| NativeError::new("CHECKOUT_NO_REMOTE", "The checkout has no remote to publish to"))?;
    let refspec = format!("{}:refs/heads/{}", input.head_sha, input.branch);
    let mut opts: Vec<String> = Vec::new();
    if !existing_mr {
        // push option ห้ามมีขึ้นบรรทัดใหม่: ใช้ <br> ซึ่ง GitLab แสดงเป็นการขึ้นบรรทัดใน description
        let one_line = |s: &str| s.replace("\r\n", "\n").replace('\n', "<br>");
        opts.push("merge_request.create".into());
        opts.push("merge_request.draft".into());
        opts.push(format!("merge_request.target={}", input.target_branch.trim()));
        opts.push(format!("merge_request.title={}", one_line(title)));
        opts.push(format!("merge_request.description={}", one_line(description)));
    }
    let mut args: Vec<&str> = vec!["push", "--porcelain"];
    for o in &opts {
        args.push("-o");
        args.push(o);
    }
    args.extend(["--", remote.as_str(), refspec.as_str()]);
    git(&local.path, &args, Duration::from_secs(180)).map_err(|e| NativeError::new("PUSH_FAILED", format!("Git did not push: {}", redact(&e))))?;
    Ok(PushOutcome { branch: input.branch.clone(), pushed_sha: input.head_sha.clone(), requested_merge_request: !existing_mr })
}

pub fn checkout_remote_url(folder: &Path, remote: &str) -> Option<String> {
    work_tree_top(folder).ok().and_then(|top| remote_url(&top, remote))
}
