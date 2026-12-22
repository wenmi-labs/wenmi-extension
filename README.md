# Wenmi Job Capture

Official browser extension for Wenmi — save job opportunities, streamline applications, and manage your career directly from your browser.

## Install from GitHub (Brave, Chrome, or Edge)

1. Open the [latest GitHub release](https://github.com/wenmi-labs/wenmi-extension/releases/latest), download the versioned `wenmi-job-capture-*.zip` from **Assets**, and extract it to a permanent local directory. Alternatively, clone the repository with Git.
2. Open `brave://extensions`, `chrome://extensions`, or `edge://extensions` in your browser.
3. Enable **Developer mode**, choose **Load unpacked**, and select the extracted repository directory containing `manifest.json`.
4. Verify that the extension ID is `nbcmfcjfhndcpjdbidcplhgeeooacfld`.
5. Open a job page, click the Wenmi extension, connect your Wenmi account, and review the extracted fields.

Use a current Chromium-based browser (Chromium 116 or newer). After clicking Connect Wenmi, complete sign-in in the separate window and reopen the extension on the job page. No build step is required. Branding assets are bundled locally. To update the extension, download the latest release ZIP and replace the extracted files in the same directory or pull the latest Git changes. Then reload the extension on the browser's extensions page.

## Production connection

Account connection requires the production backend operator to configure the extension origins below.

Account connection and saved-job links use `https://wenmi.app`. Job capture, token exchange, and refresh requests use `https://api.wenmi.app`.

The manifest includes a public key so the unpacked extension has the same ID for every GitHub installation, regardless of the local directory. The production backend must allow that ID. Merge these exact origins into its existing environment configuration:

```dotenv
EXTENSION_REDIRECT_ORIGINS=https://nbcmfcjfhndcpjdbidcplhgeeooacfld.chromiumapp.org
CORS_ORIGINS=https://wenmi.app,chrome-extension://nbcmfcjfhndcpjdbidcplhgeeooacfld
```

Keep any previously approved origins in these comma-separated lists. After updating the backend environment, recreate the production backend container so it reads the new values. If a browser store assigns a different ID when Wenmi is published there, add that store ID to the allowlists and use the store public key for development builds targeting that ID.

## Authentication regression tests

Run `node test-authentication.cjs` to check the PKCE flow, popup reopening, refresh rotation and session recovery with local fixtures.
