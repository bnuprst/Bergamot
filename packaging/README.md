# Packaging & Distribution

Bergamot releases are automated by [release.yml](../.github/workflows/release.yml) for **Windows** (`amd64` + `arm64` portable `.zip` and NSIS installers), **macOS** (universal `.dmg` + `.zip`), and **Linux** (`amd64` `.AppImage`, `.deb`, `.rpm`, and `.tar.gz`).

## Triggering a Release

1. Ensure `main` is clean and tests pass (`go test ./...` and `npm --prefix frontend test`).
2. Tag and push a version:
   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```
   You can also dry-run the build matrix without publishing a GitHub Release via **Actions → Release → Run workflow**.

## Package Managers (Scoop & Homebrew)

The release workflow generates ready-to-use `bergamot.json` (Scoop) and `bergamot.rb` (Homebrew Cask) manifests with exact SHA-256 checksums and attaches them to every GitHub Release.

To have releases **automatically update** your Scoop bucket and Homebrew tap:

1. Create two public GitHub repositories under your account:
   - `scoop-bucket` (with a `bucket/` folder)
   - `homebrew-tap` (with a `Casks/` folder)
2. Create a fine-grained GitHub Personal Access Token with **Contents: Read and write** permission on `scoop-bucket` and `homebrew-tap`.
3. Add that token as a repository secret named `TAP_GITHUB_TOKEN` in **Bergamot → Settings → Secrets and variables → Actions**.

If `TAP_GITHUB_TOKEN` is not set, the release workflow skips pushing to those repos and still publishes the generated manifests directly as release assets.

## Optional: Submitting to Winget

Once your first GitHub Release is live (with `bergamot-windows-amd64-installer.exe` and `bergamot-windows-arm64-installer.exe`):

```powershell
winget install Microsoft.WingetCreate
wingetcreate new https://github.com/bnuprst/Bergamot/releases/download/v0.1.0/bergamot-windows-amd64-installer.exe
```

Follow the prompts to open a PR against `microsoft/winget-pkgs`. Future releases can be automated with `wingetcreate update` or `vedantmgoyal9/winget-releaser`.
