# Git and GitHub stacks

Use Git for commits and [GitHub stacked pull requests](https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/creating-stacked-pull-requests)
for dependent changes. Install the GitHub CLI extension once with
`gh extension install github/gh-stack`.

## Branches and commits

Never commit directly to `master`. Preserve a Linear issue's branch name
verbatim. Otherwise use `<username>/<branch-name>` with the actual username.
Rename a nonconforming worktree branch with `git branch -m`.

Fetch origin and create the bottom branch from `origin/master`. Create each
dependent branch from the verified tip of its immediate parent in the same
repository. Use the coordinator's assigned branch and base in worker worktrees.

Commit each validated slice with a conventional subject and package scope
when clear. Stage only relevant paths or hunks. Use additional `-m` arguments
for separate paragraphs.

```bash
git add -- <pathspec>...
git commit -m "<conventional commit subject>"
```

## Submission and restacking

After local review passes, push the current branch and open a draft against
`master` or the immediate parent branch. Record the PR number, URL and head SHA.

```bash
git push -u origin HEAD
gh pr create --draft --base <parent-branch> --head <current-branch>
```

For two or more layers, have the coordinator link the open PRs by URL from
bottom to top. This also works for existing PRs in separate worktrees.

```bash
gh stack link <bottom-pr-url> <next-pr-url> ...
```

Verify the stack and each PR's base on GitHub. When a parent changes or
merges, fetch origin and check the remote branches and PR bases first.
If a layer needs replaying, use `git rebase --onto <new-base> <old-parent-sha>`
on that layer, then push with `git push --force-with-lease` after verifying
the remote tip. Correct stale PR bases with `gh pr edit <url> --base <parent>`.
Work upward, preserving each old parent SHA before rewriting it. Recheck
each layer's diff, CI and review against its updated base and head.

CI cancels superseded runs per PR. Apply `to merge` only after the configured
gates pass. Confirm the actual merge on GitHub before completing a ticket.

## Merge queue

GitHub's merge queue for `master` uses squash merging, one PR at a time.
Queue only the bottom layer targeting `master` after its gates pass and
when authorized to merge. A writer applies `to merge` to the ready PR to enqueue its
reviewed head. Removing it requests dequeue. For a retargeted PR or a new
head, remove the label, repeat the gates and reapply it. Check the queue
on GitHub after each change. A failed admission requires a fresh label event.

The label workflow uses the `merge-queue` environment restricted to `master`.
Set `MERGE_QUEUE_TOKEN` there to a repository-scoped token with Contents and
Pull requests read/write so queue events can trigger CI. Keep PR code out of
this privileged workflow. Disable any external label-to-queue integration
before enabling this trigger.

The queue runs `workspace_ci`, `fallow` and `fallow_baseline` on
the merge group. After a squash, use the recorded pre-merge parent SHA as
the replay boundary so the next layer does not reintroduce parent commits.
