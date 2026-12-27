---
'@uppy/core': minor
'@uppy/locales': minor
'@uppy/components': minor
'@uppy/react': minor
'@uppy/vue': minor
'@uppy/svelte': minor
---

Add `switchAccount()` to the Google Picker controller (`createGooglePickerController` and `useGooglePicker` in React, Vue, and Svelte) to request a token with `prompt: 'select_account'`, replace any previous Google Photos picking session and commit the new token only once opening succeeds, and guard Google Photos polling against stale in-flight polls from the previous account. If the user closes or denies the account chooser or opening fails before switching completes, the existing token and session remain intact. `GooglePickerView` now displays a "Switch account" button next to "Log out" (using the new `switchAccount` locale string).
