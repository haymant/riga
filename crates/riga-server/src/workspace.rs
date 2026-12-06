//! Per-session git worktrees.
//!
//! A run edits its own worktree on a `riga/<session>` branch, forked from the
//! base repository's `HEAD`. That gives each session a private working
//! directory: two sessions can create an app called `web` without colliding,
//! and the base checkout is never touched. Reviewing a session is a normal
//! `git diff`/merge of its branch.
//!
//! Worktrees live under `<base>/.riga/worktrees/`, which is gitignored and
//! pruned from the workspace tools, so the main checkout stays clean and no
//! tool descends into another session's tree.

use std::path::{Path, PathBuf};
use std::process::Stdio;

/// Directory, relative to the base repository, that holds session worktrees.
pub const WORKTREE_DIR: &str = ".riga/worktrees";

/// Directory, relative to a session worktree, that holds uploaded attachments.
///
/// It lives *inside* the worktree so the agent's tools resolve the same
/// relative path the prompt advertises, it is git-ignored, and the whole
/// worktree sits under the hidden `.riga/` tree so a desktop dev watcher does
/// not reload on every upload.
pub const ATTACHMENTS_DIR: &str = "tmp/riga-attachments";

/// Reduce a client-supplied session id to a safe path and branch component.
pub fn sanitize_session(session_id: &str) -> String {
    let cleaned: String = session_id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
                character
            } else {
                '-'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "session".to_owned()
    } else {
        cleaned
    }
}

/// The worktree directory for a session, whether or not it exists yet.
pub fn worktree_path(base: &Path, session_id: &str) -> PathBuf {
    base.join(WORKTREE_DIR).join(sanitize_session(session_id))
}

/// The branch a session's worktree is checked out on.
pub fn branch_name(session_id: &str) -> String {
    format!("riga/{}", sanitize_session(session_id))
}

/// Ensure the session's worktree exists and return its path.
///
/// Forks from the base repository's `HEAD` at first call and is idempotent
/// afterwards, so every run in a session edits the same tree. A workspace that
/// is not a git checkout is used directly: isolation is unavailable, but the
/// agent still works rather than failing outright.
pub async fn ensure_worktree(base: &Path, session_id: &str) -> Result<PathBuf, String> {
    let path = worktree_path(base, session_id);
    // The `.git` *file* is what a linked worktree has; the base repo has a
    // `.git` directory. Checking for either distinguishes "already created"
    // from "not yet".
    if path.join(".git").exists() {
        seed_worktree_config(base, &path);
        return Ok(path);
    }
    if !base.join(".git").exists() {
        tracing::warn!(
            workspace = %base.display(),
            "workspace is not a git repository; running without worktree isolation"
        );
        return Ok(base.to_path_buf());
    }
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|error| format!("could not create the worktree directory: {error}"))?;
    }
    let branch = branch_name(session_id);
    // A worktree whose directory was deleted out from under git (a cleaned
    // workspace, a removed dev tree) leaves an administrative registration that
    // still "owns" its branch. Both `worktree add` forms then fail — `-b` with
    // "branch already exists" and the attach form with "already used by
    // worktree" — even though the tree is gone. Prune those stale entries
    // first; it only drops registrations whose directory is missing, so a live
    // session is untouched.
    let _ = run_git(base, &["worktree", "prune"]).await;
    // A fresh branch; if it already exists (a removed-and-recreated worktree),
    // attach to it instead.
    if run_git(
        base,
        &["worktree", "add", "-b", &branch, &path.to_string_lossy()],
    )
    .await
    {
        seed_worktree_config(base, &path);
        return Ok(path);
    }
    if run_git(base, &["worktree", "add", &path.to_string_lossy(), &branch]).await {
        seed_worktree_config(base, &path);
        return Ok(path);
    }
    Err(format!(
        "git worktree add failed for branch `{branch}`; run `git worktree list` in the workspace"
    ))
}

/// MCP configuration the base workspace may define, mirrored into every session
/// worktree.
///
/// A linked worktree only contains **committed** files, so a `.mcp.json` that is
/// not committed — and a `.riga-mcp-registry.json` that is gitignored — would be
/// invisible under the isolated tree, and the `skill`/read tools that resolve
/// against the worktree would not find them either. Copying keeps the two roots
/// consistent.
const WORKTREE_MCP_CONFIG: [&str; 2] = [".mcp.json", ".riga-mcp-registry.json"];

/// Skill trees mirrored into every session worktree, so the `skill` tool and any
/// file search find them regardless of which files happen to be committed.
const WORKTREE_SKILL_DIRS: [&str; 1] = ["skills"];

fn seed_worktree_config(base: &Path, worktree: &Path) {
    for name in WORKTREE_MCP_CONFIG {
        let from = base.join(name);
        if !from.is_file() {
            continue;
        }
        let to = worktree.join(name);
        // `.riga-mcp-registry.json` is a runtime-generated mirror, so refresh it;
        // `.mcp.json` may be edited inside the worktree, so leave an existing copy.
        let refresh = name == ".riga-mcp-registry.json";
        if to.is_file() && !refresh {
            continue;
        }
        if let Err(error) = std::fs::copy(&from, &to) {
            tracing::warn!(file = %name, %error, "could not mirror MCP config into the session worktree");
        }
    }
    for name in WORKTREE_SKILL_DIRS {
        if let Err(error) = mirror_dir(&base.join(name), &worktree.join(name)) {
            tracing::warn!(dir = %name, %error, "could not mirror skills into the session worktree");
        }
    }
}

/// Recursively copy `from` into `to`, overwriting files. A missing source is a
/// no-op. Used to bring the workspace's uncommitted `skills/` into a worktree,
/// which a linked worktree does not otherwise contain.
fn mirror_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    if !from.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            mirror_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Reduce a client-supplied file name to a safe path component.
pub fn safe_attachment_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_') {
                character
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "attachment".to_owned()
    } else {
        cleaned
    }
}

/// Ensure the session's worktree and attachment directory exist, returning the
/// directory to write into. Falls back to the base workspace when the session id
/// is empty, so a client that predates session-scoped uploads still works.
pub async fn ensure_attachment_dir(base: &Path, session_id: &str) -> Result<PathBuf, String> {
    let root = if session_id.is_empty() {
        base.to_path_buf()
    } else {
        ensure_worktree(base, session_id).await?
    };
    let dir = root.join(ATTACHMENTS_DIR);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|error| format!("could not create the attachment directory: {error}"))?;
    Ok(dir)
}

/// Write attachment bytes under `dir` with a unique, sanitized name.
///
/// Returns the path relative to the worktree root (what the prompt advertises
/// and the tools read) and the byte length.
pub async fn store_attachment(
    dir: &Path,
    name: &str,
    bytes: &[u8],
) -> Result<(String, usize), String> {
    let file_name = format!("{}-{}", now_millis(), safe_attachment_name(name));
    tokio::fs::write(dir.join(&file_name), bytes)
        .await
        .map_err(|error| error.to_string())?;
    Ok((format!("{ATTACHMENTS_DIR}/{file_name}"), bytes.len()))
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default()
}

/// Run a git command in `base`, returning whether it succeeded. stderr is
/// surfaced through `tracing` so a failure is diagnosable without failing the
/// caller, which retries or falls back.
async fn run_git(base: &Path, args: &[&str]) -> bool {
    let output = tokio::process::Command::new("git")
        .arg("-C")
        .arg(base)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .await;
    match output {
        Ok(output) if output.status.success() => true,
        Ok(output) => {
            tracing::warn!(
                args = ?args,
                stderr = %String::from_utf8_lossy(&output.stderr).trim(),
                "git command failed"
            );
            false
        }
        Err(error) => {
            tracing::warn!(?error, "git could not be executed");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        branch_name, ensure_attachment_dir, ensure_worktree, sanitize_session, store_attachment,
        worktree_path,
    };

    #[test]
    fn session_ids_are_sanitized_for_paths_and_branches() {
        assert_eq!(sanitize_session("session-1"), "session-1");
        assert_eq!(sanitize_session("../../etc/passwd"), "------etc-passwd");
        assert_eq!(
            sanitize_session("550e8400-e29b-41d4-a716-446655440000"),
            "550e8400-e29b-41d4-a716-446655440000"
        );
        assert_eq!(sanitize_session(""), "session");
        assert_eq!(branch_name("session 1"), "riga/session-1");
    }

    #[test]
    fn worktree_path_is_under_the_ignored_directory() {
        let path = worktree_path(std::path::Path::new("/repo"), "abc");
        assert!(path.ends_with(".riga/worktrees/abc"), "{}", path.display());
    }

    #[tokio::test]
    async fn worktrees_mirror_the_base_mcp_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(base)
                .args(args)
                .output()
                .unwrap()
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "test@example.com"]);
        git(&["config", "user.name", "Test"]);
        std::fs::write(base.join("seed.txt"), "from head").unwrap();
        git(&["add", "."]);
        git(&["commit", "-q", "-m", "seed"]);
        // `.mcp.json` is committed; the registry is gitignored (never in git).
        std::fs::write(base.join(".mcp.json"), "{\"mcpServers\":{}}").unwrap();
        std::fs::write(
            base.join(".riga-mcp-registry.json"),
            "[{\"name\":\"riga-flow\"}]",
        )
        .unwrap();
        // Skills that are uncommitted must still reach the worktree.
        std::fs::create_dir_all(base.join("skills/demo")).unwrap();
        std::fs::write(
            base.join("skills/demo/SKILL.md"),
            "---\nname: demo\n---\nbody",
        )
        .unwrap();

        let worktree = ensure_worktree(base, "session-1").await.unwrap();
        assert!(
            worktree.join(".mcp.json").is_file(),
            "committed config not mirrored"
        );
        assert!(
            worktree.join(".riga-mcp-registry.json").is_file(),
            "gitignored registry not mirrored into the worktree"
        );
        assert!(
            worktree.join("skills/demo/SKILL.md").is_file(),
            "uncommitted skills not mirrored into the worktree"
        );
        // A second call (worktree already exists) still mirrors the registry.
        std::fs::remove_file(worktree.join(".riga-mcp-registry.json")).unwrap();
        let again = ensure_worktree(base, "session-1").await.unwrap();
        assert!(again.join(".riga-mcp-registry.json").is_file());
    }

    #[tokio::test]
    async fn worktrees_fork_from_head_and_are_isolated_per_session() {
        // Real git, in a throwaway repo.
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(base)
                .args(args)
                .output()
                .unwrap()
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "test@example.com"]);
        git(&["config", "user.name", "Test"]);
        std::fs::write(base.join("seed.txt"), "from head").unwrap();
        git(&["add", "."]);
        git(&["commit", "-q", "-m", "seed"]);

        let first = ensure_worktree(base, "session-1").await.unwrap();
        // A session worktree is a checkout of HEAD.
        assert_eq!(
            std::fs::read_to_string(first.join("seed.txt")).unwrap(),
            "from head"
        );
        assert_eq!(first, worktree_path(base, "session-1"));
        // Idempotent: a second call returns the same tree rather than failing on
        // the existing branch.
        assert_eq!(ensure_worktree(base, "session-1").await.unwrap(), first);

        // A different session gets a different directory, so two runs can
        // create the same path without colliding.
        let second = ensure_worktree(base, "session-2").await.unwrap();
        assert_ne!(first, second);
        std::fs::write(first.join("app.txt"), "one").unwrap();
        std::fs::write(second.join("app.txt"), "two").unwrap();
        assert_eq!(
            std::fs::read_to_string(first.join("app.txt")).unwrap(),
            "one"
        );
        assert_eq!(
            std::fs::read_to_string(second.join("app.txt")).unwrap(),
            "two"
        );

        // The base checkout is untouched by either session.
        assert!(!base.join("app.txt").exists());
    }

    #[tokio::test]
    async fn a_deleted_worktree_is_pruned_and_recreated() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(base)
                .args(args)
                .output()
                .unwrap()
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "test@example.com"]);
        git(&["config", "user.name", "Test"]);
        std::fs::write(base.join("seed.txt"), "from head").unwrap();
        git(&["add", "."]);
        git(&["commit", "-q", "-m", "seed"]);

        let first = ensure_worktree(base, "session-1").await.unwrap();
        // Simulate a workspace whose worktrees were deleted without `git
        // worktree remove`: the directory is gone, but the branch and the
        // administrative registration remain. Before the prune, every later
        // `worktree add` for this session failed with "already used by
        // worktree".
        std::fs::remove_dir_all(&first).unwrap();
        let recreated = ensure_worktree(base, "session-1").await.unwrap();
        assert_eq!(recreated, worktree_path(base, "session-1"));
        assert!(recreated.join(".git").exists());
        assert_eq!(
            std::fs::read_to_string(recreated.join("seed.txt")).unwrap(),
            "from head"
        );
    }

    #[tokio::test]
    async fn a_non_git_workspace_falls_back_to_itself() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        assert_eq!(ensure_worktree(base, "session-1").await.unwrap(), base);
    }

    #[tokio::test]
    async fn attachments_land_inside_the_session_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .arg("-C")
                .arg(base)
                .args(args)
                .output()
                .unwrap()
        };
        git(&["init", "-q"]);
        git(&["config", "user.email", "test@example.com"]);
        git(&["config", "user.name", "Test"]);
        std::fs::write(base.join("seed.txt"), "from head").unwrap();
        git(&["add", "."]);
        git(&["commit", "-q", "-m", "seed"]);

        let attachment_dir = ensure_attachment_dir(base, "session-1").await.unwrap();
        let (relative, size) = store_attachment(&attachment_dir, "my report.txt", b"hello")
            .await
            .unwrap();
        assert_eq!(size, 5);
        // The prompt advertises this relative path and the tools read it there.
        assert!(relative.starts_with("tmp/riga-attachments/"));
        assert!(relative.ends_with("-my_report.txt"));
        assert!(
            worktree_path(base, "session-1").join(&relative).is_file(),
            "attachment should be inside the session worktree"
        );
        // The base checkout stays clean.
        assert!(!base.join(&relative).exists());
    }
}
