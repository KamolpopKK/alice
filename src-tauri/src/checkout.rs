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
    if status.success() {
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
        if x == 'R' || x == 'C' {
            parts.next(); // ชื่อเดิมของไฟล์ที่ rename
        }
        let change = match (x, y) {
            ('?', '?') => "untracked",
            ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D') => "conflicted",
            ('R', _) | (_, 'R') => "renamed",
            ('A', _) => "added",
            ('D', _) | (_, 'D') => "deleted",
            _ => "modified",
        };
        out.push(ChangedFile { path, change, staged: x != ' ' && x != '?' });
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

/// Reads the checkout's state from Git. Only the remote check touches the network.
pub fn inspect(folder: &Path, remote_timeout: Duration) -> Result<LocalCheckout> {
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
        (Some(b), Some(r)) => match git(&path, &["ls-remote", "--heads", "--", r, &format!("refs/heads/{b}")], remote_timeout) {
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
            for mr in v["mergeRequests"].as_array().into_iter().flatten() {
                merge_requests.push(MergeRequestRef {
                    iid: mr["iid"].as_u64().unwrap_or_default(),
                    title: mr["title"].as_str().unwrap_or_default().to_string(),
                    web_url: mr["webUrl"].as_str().unwrap_or_default().to_string(),
                    draft: mr["draft"].as_bool().unwrap_or(false),
                    target_branch: mr["targetBranch"].as_str().unwrap_or_default().to_string(),
                });
            }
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
