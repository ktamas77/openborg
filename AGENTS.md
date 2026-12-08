# Contributing to OpenBorg

Read [Product](docs/PRODUCT.md), [Architecture](docs/ARCHITECTURE.md), [Roadmap](docs/ROADMAP.md), and [Security](docs/SECURITY.md) before changing application boundaries or adding infrastructure. The architecture is approved. Keep delivery status and upcoming decisions explicit in the roadmap.

- Deliver working slices through the web application and the documented Compose entry point. Keep local and VPS deployment on the same images and configuration model.
- Keep the control plane outside agent workspaces. Execute model-selected tools only through the scoped runtime and keep the Docker API exclusive to the runtime manager.
- Preserve per-agent workspace, browser, and run history across routine stop, restart, and upgrade. Any destructive action needs explicit confirmation.
- Keep OpenBorg's run and event contracts provider-neutral. Use official provider integrations and documented authentication.
- Treat tool inputs, files, websites, and tool output as untrusted. Enforce permissions outside the model and account for reconnects, retries, cancellation, and concurrent agents.
- Add targeted runtime integration and browser end-to-end tests for user-visible changes. Prefer disposable workers and a controlled test website. Gate live providers separately from normal CI.
- Open a pull request for every change to `main`. Run the applicable local checks before pushing. The pre-push hook runs lint, type checks, and unit tests. `npm ci` enables it, or run `git config core.hooksPath .githooks` once if npm scripts are disabled. Add a regression test that exercises the failing behavior when fixing a bug.
- Read CodeMouse's review and inline feedback on the current PR head. Address every concern, resolve its review thread after verifying the fix, and wait for CodeMouse to approve the current commit.
- Use `bin/merge-reviewed-pr PR_NUMBER` to run GitHub auto-merge after the pull request is ready. GitHub requires the CodeMouse approval status on the current commit and all review conversations to be resolved. The command verifies the bot review before publishing the status. Required lint, type checks, tests, deployment rehearsals, and desktop package checks must pass. Delete the source branch automatically after merge.
- Update all relevant documentation in the same change as the code. Review the README, changelog, product, architecture, security, roadmap, and deployment or integration guides. Record what actually ships and any new setup steps or known limits. Maintain the changelog for shipped work and the roadmap for decisions, planned work, and release sign-off evidence.
- Whenever adding a feature, record it in the changelog and bump the version appropriately. Keep the application and desktop package versions and lockfiles in sync. Use semantic versioning for feature, fix, and breaking releases.
- Tag a release when a batch of shipped work is complete: its pull requests are merged, the changelog and documentation are current, and CI and the install, upgrade and rollback rehearsal have passed on that `main` commit. Push `vX.Y.Z` matching the package versions. A stable tag builds the signed desktop installers, publishes the GitHub release, and publishes the Docker Hub images, so tag once per batch and follow [Signed desktop releases](docs/DEPLOYMENT.md#signed-desktop-releases). Confirm the published release and its checksums afterwards.
- Keep the web UI minimal and consistent. Reuse existing controls, spacing, colors, focus states, and dialog patterns. Lead with the next useful action and reveal configuration as needed. Check narrow layouts and keyboard access.
- Pin and license-check dependencies and images before distributing them.

## Standing rule for public websites

For new public websites and public-page changes, include and maintain SEO, answer-engine support, and link previews. Use crawlable server-rendered content, descriptive titles and descriptions, absolute canonicals, appropriate JSON-LD, `robots.txt`, and a canonical XML sitemap. Publish both `llms.txt` and `llms-full.txt` with accurate, current facts and links. Include Open Graph and X/Twitter cards with a publicly fetchable preview image and descriptive alt text. Keep private and preview pages out of the index. Verify the deployed pages and discovery files whenever the site is published.
