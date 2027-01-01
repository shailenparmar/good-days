# Claude Code Instructions — Auth

### Off-Thread Unlock Pipeline (v3.1.2+, Phase 1 of foolproof unlock redesign)

The full unlock cryptographic pipeline now runs in a Web Worker — `src/features/auth/auth.worker.ts`. Main thread stays painting (placeholder bold sweep, red-flash, "checking" state) while PBKDF2 + key derivation + DEK unwrap execute off-thread.

**Why:** Previously, `handlePasswordSubmit` ran PBKDF2 (hash check, ~200ms) on the main thread synchronously, then kicked off a "background" IIFE that ran a second PBKDF2 (KEK derive) — but `crypto.subtle.deriveKey` actually executes on the main thread in browsers despite returning a Promise. On a stressed/throttled tab, the two PBKDF2 passes plus IDB-bound work could freeze the UI for 15+ seconds with zero painted frames between Enter and unlock. Users would press Enter, see nothing, press Enter again, and assume the second press unlocked it (it didn't — `isSubmitting` guard makes the 2nd press a no-op).

**Architecture:**

| File | Role |
|------|------|
| `auth.worker.ts` | Dedicated worker. Single message handler: `verifyAndDerive` runs PBKDF2 hash check + (on match) password KEK derivation + (if wrappedDEK exists) DEK unwrap. Returns `{ ok, mode, keyJWK }` in one atomic message. Also handles `warmup` for cache priming. |
| `useAuthWorker.ts` | React hook wrapping the worker. Holds one persistent worker per LockScreen lifecycle. Pre-warms on mount via `warmup` message. |
| `useAuth.ts` | `handlePasswordSubmit` now calls `verifyAndDerive`, awaits the result, imports the JWK back into a `CryptoKey` on the main thread (cheap), then atomically sets `isLocked=false` + `encryptionKeyReady=true`. |

**Atomic unlock:** The "unlock" and "encryption key ready" transitions now happen in the same React tick — no more `encryptionKeyReady` race window where the lock screen is dismissed but the DEK isn't ready yet. (The flag itself still exists for `useJournalEntries` to depend on; Phase 3 of the redesign removes it entirely.)

**Pre-warming:** `useAuthWorker` posts a `warmup` message on mount that does a throwaway `crypto.subtle.importKey`. Pays JIT/WebCrypto-init cost before the user finishes typing.

**Logged metrics:** `auth.unlock` and `auth.unlock.fail` now include `workerMs` (round-trip wall-clock time for the worker call). Use this to validate the freeze is gone in the action log.

**Worker message protocol:**
```ts
// in
{ id, type: 'verifyAndDerive', password, salt, expectedHash, wrappedDEK, encryptSalt }
{ id, type: 'warmup' }

// out
{ id, ok: true, mode: 'dek' | 'password', keyJWK }
{ id, ok: false }
{ id, error: string }
{ id, warmed: true }
```

**ENCRYPT_SALT export:** `src/shared/crypto.ts` now exports `ENCRYPT_SALT` (was module-private) so the worker can derive the password KEK with the same salt as the main thread.

**What this does NOT change yet (deferred to later phases):**
- LockScreen UI is unchanged. The "checking" placeholder overlay pattern from v3.0.10 is still used. Phase 2 will rewrite LockScreen as a state machine with a fullscreen "checking" state.
- `encryptionKeyReady` flag still exists — Phase 3 deletes it and passes the DEK directly as a prop.
- Idempotent submit (per-press pulse for visible feedback while one is in flight) — Phase 4.

### Lock Screen Rate Limiting (v2.4.131+)

After 3 consecutive failed password attempts, the lock screen enforces an exponential backoff cooldown before the next attempt. During cooldown, the input and submit button are disabled, and the placeholder shows a countdown number with the bold sweep animation.

**Backoff schedule:** `min(2^(attempts-3), 32)` seconds — 1s, 2s, 4s, 8s, 16s, max 32s. Resets to 0 on successful unlock.

**Countdown display:** The placeholder text switches from "password" to the remaining seconds (e.g., "4"). The bold sweep animation resets on each number change. Input is cleared when cooldown starts. When cooldown ends, the input auto-focuses via `requestAnimationFrame` (deferred so the input is no longer `disabled` in the DOM). Clicking outside blurs the input and shows the "password" placeholder.

**No auto-focus on lock (v2.6.67+):** The lock screen input does NOT auto-focus. This lets the "password" bold sweep placeholder show immediately. Typing anywhere auto-focuses the input via a `keydown` listener (printable chars only, skips modifiers). Previously used `autoFocus` which hid the placeholder on lock.

**Click-outside blur (v2.6.7+):** Clicking outside the password input on the lock screen blurs it (removes focus styling). Uses `onMouseDown` on the container div to programmatically blur the input.

**Visible submit feedback (v3.0.10+):** Pressing Enter on the lock screen now produces immediate visible feedback. Previously `isSubmitting` was set but nothing in the UI consumed it (input went `disabled` with no styling change), so on a busy device the user saw nothing happen during the ~200ms PBKDF2 hash check.

- **Placeholder swap:** When `isSubmitting`, `placeholderText` becomes `"checking"` (overrides both `"password"` and the cooldown countdown). `showPlaceholder` is forced `true` while submitting so the sweep is always visible regardless of focus/value state. A dedicated `useEffect` resets `boldCount = 0`, `animPhase = 'bold'` on `isSubmitting` transitions so the sweep restarts cleanly each submit.
- **Border swap:** `getBorderColor()` returns the focused-state `textColor` while `isSubmitting`, ahead of `isPressed`/`isFocused`/`passwordInput` checks but behind the red flash. Visible thicker border at the moment of submit.
- **flashRed timing:** Bumped from 3 pulses over 400ms (80ms on/off) to 4 pulses over 600ms with the first pulse held 150ms. Short pulses on a stressed render thread were getting coalesced invisibly; the longer first pulse guarantees at least one painted red frame.
- **Typing cancels the flash (v3.1.43):** All wrong-password flashes (lock screen, password settings, v3 backup import) use `useRedFlash` (`src/shared/hooks/useRedFlash.ts`). Every password `onChange` calls `cancelFlash()`, which clears the whole timer chain. Red means "the last attempt was wrong" and must never land on the new one.
- **Success path leaves `isSubmitting=true`:** On `success === true`, `handleSubmit` returns early without `setIsSubmitting(false)`. The lock screen is about to unmount, so leaving the flag set keeps the "checking" placeholder visible through the final paint instead of flashing back to "password" or focused state for one frame. Only the failure path resets the flag.

Code location: `src/features/auth/components/LockScreen.tsx`

### Deferred Key Derivation (v2.7.21+)

Password unlock is split into two phases for instant feedback:

**Phase 1 — Hash check (blocks, ~200ms):** `hashPassword` (one PBKDF2 100k iterations) + `timingSafeEqual` comparison. Returns `true`/`false` immediately. Wrong password flashes red. Right password dismisses lock screen (`setIsLocked(false)`) before any key derivation.

**Phase 2 — Key derivation (background, non-blocking):** On correct password, a fire-and-forget async IIFE runs `derivePasswordKey` (second PBKDF2) + `exportKeyToJWK` + sets `encryptionKeyReady = true`. The `useJournalEntries` effect watches `encryptionKeyReady` and loads/decrypts entries when it flips. Entries "spawn" into the journal as they load.

**Frame yield:** `LockScreen.handleSubmit` yields a `requestAnimationFrame` after `setIsSubmitting(true)` so React can paint the disabled state before the blocking PBKDF2 call.

**Re-lock case:** When ESC-locking and re-unlocking, the encryption key is still in memory (`encryptionKeyReady` never went false). `App.tsx` checks `auth.encryptionKeyReady` — if already true, calls `reloadEntries()` directly. The background derivation still runs but is harmless (overwrites with the same key).

**Progressive entry loading (v2.7.23+):** `initJournalStorage` accepts an optional `onProgress` callback. When provided, entries decrypt one at a time (sequential `for` loop instead of `Promise.all`), calling `onProgress` with the cumulative sorted array. **Note (v3.1.0+):** This path is no longer used by the unlock flow — `useJournalEntries` now calls `loadEntryIndex()` instead. The progressive callback is preserved on `initJournalStorage` for legacy paths and optional re-introduction.

**Batched emits + single sort (v3.0.9+):** When the progressive path is used, `getEntriesFromIndexedDB` only emits every 25 entries or 50ms (whichever first), and sorts once at the end of the loop. Constants: `BATCH_SIZE = 25`, `BATCH_MS = 50`. Superseded by the v3.1.0 two-phase architecture for the unlock hot path; kept for the rare progressive-decrypt path.

**Two-phase load architecture (v3.1.0+):** Unlock no longer decrypts every entry before the editor is usable. Previously a user with 1000+ entries would wait 20+ seconds because the sidebar render gated on full-corpus decrypt + state hydration. The decoupling: an entry's *index* (date, startedAt, lastModified) is plaintext on the encrypted record; only `content` and `title` need decryption.

- **Phase A — `loadEntryIndex()` in `journalStorage.ts`:** Reads all records from IDB, returns `{ entries, encryptedDates }`. For encrypted records, returns a stub `{ date, startedAt, lastModified, content: '', title: undefined }` and adds the date to `encryptedDates`. Legacy plaintext entries are returned in full and are NOT in the set. Fast path: no AES-GCM. Falls back to `initJournalStorage()` for migrations or dead-mans-switch.
- **Phase B — decrypt today + selectedDate:** `useJournalEntries` calls `loadSingleEntry()` for `getTodayDate()` and the persisted `selectedDate` (deduped) so the editor is writable within ~10ms of Phase A completing.
- **Lazy decrypt on navigation:** The `selectedDate` effect checks `loadedDatesRef.current.has(date)`; if not, calls `loadSingleEntry`, patches the entry into state, and updates `currentContent`. Logged as `journal.entry.lazyLoaded` with `durationMs`.
- **Safety guards:** `loadedDatesRef: useRef<Set<string>>` tracks which dates have full content. `saveEntry` and `saveTitle` (when an entry already exists) refuse to write if the date isn't loaded — without this, typing on a not-yet-decrypted past entry would wipe its ciphertext on first keystroke. Skipped saves are logged as `journal.save.skipped` / `journal.saveTitle.skipped`. Brand-new title-only entries (no `existingIndex`) and the in-memory "ensure today" placeholder (no ciphertext exists yet) are added to `loadedDatesRef` immediately.
- **`reloadEntries()` (re-lock + unlock path):** Mirrors the two-phase flow. Clears `loadedDatesRef` first.
- **Multi-tab `onEntrySaved`:** Adds the patched date to `loadedDatesRef` since it just got fresh content from another tab.
- **Action log:** `journal.index.loaded` (Phase A duration), `journal.loaded` (total to interactive), `journal.entry.lazyLoaded` (per-entry lazy decrypt).

Code locations: `useAuth.ts` (`handlePasswordSubmit`), `LockScreen.tsx` (`handleSubmit`), `App.tsx` (`handlePasswordSubmit`), `journalStorage.ts` (`initJournalStorage`, `getEntriesFromIndexedDB`, `loadEntryIndex`, `loadSingleEntry`), `useJournalEntries.ts` (Phase A + B load effect, `selectedDate` lazy-decrypt effect, `loadedDatesRef`, `reloadEntries`, `journal.loaded` / `journal.index.loaded` / `journal.entry.lazyLoaded` logs)

### Set-Password Auto-Focus (v3.1.1+)

Previously `PasswordSettings` intentionally did NOT auto-focus the input when settings opened with no password — the rationale was "typing should go to the editor." But this created a footgun: the user would see the "set password" placeholder, type, watch their password go silently into the journal editor, press Enter, and nothing would happen because the form's input was empty (`if (!input.trim()) return;` early-returned).

Now there's a `useEffect` in `PasswordSettings.tsx` that focuses the input when `!hasPassword && showInput && !isSaving && step === 'set'` — i.e., the set-password flow is the active state. Auto-focus uses `requestAnimationFrame` so the focus lands after React commits. The "change password" flow already auto-focused via `handleChangePasswordClick`; this brings parity for the no-password case.

`flashRed` in `PasswordSettings.tsx` was also bumped from 3 short pulses (400ms total, 80ms each) to 4 longer pulses (600ms total, first held 150ms) — matching the `LockScreen` flashRed update from v3.0.10. Short pulses on a stressed render thread were getting coalesced invisibly.

### Password Dead Man's Switch (v2.1.32+)

If a user has password protection enabled and then clears cookies/site data (which wipes localStorage but not IndexedDB), the journal entries self-destruct on next load. This prevents someone from bypassing the password by clearing browser data.

**How it works:**
1. When a password is set, `await setPasswordProtectedFlag(true)` writes `{ key: 'passwordProtected', value: true }` to the IndexedDB metadata store
2. When a password is removed, `await setPasswordProtectedFlag(false)` clears it
3. On `initJournalStorage()`, if the flag is `true` but `localStorage.getItem('passwordHash')` is `null`, all entries and metadata are cleared from IndexedDB and an empty array is returned

**Important:** `setPasswordProtectedFlag()` is `await`ed in both `setPassword()` and `removePassword()` (v2.1.35+). Previously it was fire-and-forget, meaning the flag write could fail silently or not complete before tab close.

Both `setPassword()` and `removePassword()` also clear `sessionStorage.removeItem(SESSION_UNLOCKED_KEY)` to invalidate any stale session unlock state (v2.1.35+).

Code: `setPasswordProtectedFlag()` in `journalStorage.ts`, called from `useAuth.ts` on set/remove password. Detection logic in `initJournalStorage()`.

### App Reset Fix (v2.1.32+)

The "reset app" flow in SettingsPanel now calls `cancelPendingSaves()` before clearing storage. Previously, a pending debounced save could fire after `localStorage.clear()` / IndexedDB delete and re-write an entry. Also clears IndexedDB stores explicitly before deleting the database, ensuring clean teardown even with other open connections.

### Password Focus Behavior (IMPORTANT)

The password input has specific focus rules to avoid stealing keystrokes from the editor.

**Core principle:** When settings opens, typing should go to the editor (the main writing experience). The password input only captures keystrokes when the user explicitly engages with it.

#### When Settings Opens (No Password Set)

| What happens | Why |
|--------------|-----|
| Password input is **visible** | User can see "set password" placeholder |
| Password input is **NOT focused** | Typing goes to editor, not password input |
| User must **click** the input | Explicitly starts the password flow |

This is intentional. The "type anywhere to focus editor" feature in App.tsx skips if already in an `<input>`, so:
- Input NOT focused → typing goes to editor
- Input IS focused → typing goes to password input

**Cross-platform fix (v1.10.18):** The password input uses `tabIndex={-1}` to prevent the browser from auto-focusing it when the settings panel opens. On **Windows**, clicking a button gives it focus (unlike macOS where the textarea retains focus), and the browser may then auto-focus the first input in newly rendered content. `tabIndex={-1}` removes the input from the browser's focus order while still allowing focus via click or programmatic `.focus()` calls.

#### When Password Flow Is Active

Once the user clicks the input or "change password" button, auto-focus IS used:

| Scenario | Auto-focus? | How |
|----------|-------------|-----|
| Click "change password" button | Yes | `requestAnimationFrame(() => inputRef.current?.focus())` |
| After green flash (step complete) | Yes | `flashGreen(..., true)` with `refocusAfter` |
| After red flash (wrong password) | Yes | `requestAnimationFrame(() => inputRef.current?.focus())` |
| After ESC within flow | Yes | Keeps focus (ready to retype) |
| Click outside input | No | Blurs (user clicked away) |

#### State Variables

```tsx
// Whether to show the input at all
const [showInput, setShowInput] = useState(!hasPassword);

// Key distinction:
// - hasPassword=false: showInput=true on mount, but NOT auto-focused
// - hasPassword=true: showInput=false until "change password" clicked
```

#### Code Location

`src/features/auth/components/PasswordSettings.tsx`

The component has a comment explaining why we DON'T auto-focus on mount:
```tsx
// NOTE: We intentionally do NOT auto-focus when showInput becomes true on mount.
// When settings opens (no password set), typing should go to the editor, not the password input.
```

### Password Flow ESC Behavior

| State | `showInput` | `isSaving` | ESC Result |
|-------|-------------|------------|------------|
| Split buttons | `false` | `false` | Close settings (then base state → lock) |
| "old password" step | `true` | `false` | → Split buttons |
| "new password" step | `true` | `false` | → "old password" |
| "confirm" step | `true` | `false` | → "old password" |
| "set password" (set) | `true` | `false` | If has content → clear input, keep focus. If empty+focused → blur (defocus). If empty+unfocused → pass through to App.tsx |
| "one more time" (set-confirm) | `true` | `false` | → "set password" |
| "password saved" | `true` | `true` | Lock (handler skips, already at base) |

### Click-to-Dismiss Behavior

Password flows can be dismissed by clicking outside the input:

- **After "password saved"** - Press any key to dismiss (clicks don't dismiss — they're intentional actions)
- **During "change password" flow** - Click outside input returns to split buttons
- **During "set password" flow** - Click outside input resets to first step and blurs

### Keystroke to Dismiss Pattern (IMPORTANT)

Status messages (like "saved. lock with esc." or "3 entries imported") dismiss on **keystroke only**, not clicks. Clicks are intentional actions — the user might be clicking to do something else, not to dismiss the status.

```tsx
useEffect(() => {
  if (!showingStatus) return;

  const dismiss = () => {
    // Reset state here
  };

  // Use capture phase so this runs BEFORE any stopPropagation calls in buttons/pickers
  window.addEventListener('keydown', dismiss, true);

  return () => {
    window.removeEventListener('keydown', dismiss, true);
  };
}, [showingStatus]);
```

**Why capture phase?** Many UI components call `e.stopPropagation()` on keydown (buttons, pickers, etc.). Without capture phase, the dismiss handler might not fire. Capture phase runs **before** bubble phase.

**Why keystroke only?**
- Clicks are intentional — user clicked to do something, not to dismiss
- Keystrokes indicate "I'm done looking at this status, moving on"
- If the panel closes, the status naturally disappears with it

**Where this pattern is used:**
- Password "saved. lock with esc." dismiss (`PasswordSettings.tsx`)
- Import feedback dismiss (`ExportButtons.tsx`)

### Click Outside to Dismiss (Different Pattern)

For dismissing *interactive flows* (not status messages), click outside IS appropriate:

- Click outside password input → dismiss password flow (`PasswordSettings.tsx`)

This uses capture phase to run before `stopPropagation()` calls.

### Dynamic Status Colors (Confirm & Error)

Status colors use green (confirm) and red (error) hues with **hue avoidance** to stay visually distinct from the user's text color, and **contrast-guaranteed lightness** for readability on any background.

**Algorithm (v1.9.18+):**
1. **Hue avoidance:** If the ideal hue (green 120° or red 0°) is within 60° of the text color, smoothly blend toward a fallback hue using smoothstep easing. Two fallbacks per color (CW and CCW) ensure the shift always goes AWAY from the text hue, never through it.
2. **Lightness solver:** Binary search for dark (0-50%) and light (50-100%) solutions that meet 3.5:1 contrast. Sigmoid blend picks between them based on background luminance.
3. **Contrast safety net:** If the sigmoid blend lands in the dead zone (mid-tone backgrounds where averaging dark+light fails), snap to whichever direction gives better contrast.

**Hue avoidance details:**
```
Text hue far from ideal (≥60°):
  → Use ideal hue (green=120° or red=0°)

Text hue close to ideal (<60°):
  → Smoothly blend toward fallback on the opposite side
  → Smoothstep easing: no jump at boundary, full shift at center
  → Direction: always AWAY from text (two fallbacks per color)
```

**Fallback hues (directional):**
| Color | CW Fallback | CCW Fallback | Logic |
|-------|-------------|--------------|-------|
| Confirm (120°) | 210° (blue) | 60° (yellow-green) | Text CW from green → push CCW, and vice versa |
| Error (0°) | 50° (orange) | 310° (magenta) | Text CW from red → push CCW, and vice versa |

**Why two fallbacks?** A single fallback can lerp THROUGH the text hue. Example: error (0°) avoiding text at 330° with fallback 320° — the shortest arc goes 0°→340°→320°, passing right through 330°. With directional fallbacks, the algorithm picks the fallback on the opposite side (50° orange), so the path goes 0°→25°→50°, safely away from 330°.

**Constants:**
| Name | Value | Purpose |
|------|-------|---------|
| `RED_HUE` | 0° | Ideal error hue |
| `GREEN_HUE` | 120° | Ideal confirm hue |
| `SATURATION` | 100% | Maximum saturation |
| `TARGET_CONTRAST` | 3.5 | WCAG large text standard |
| `MIN_HUE_DISTANCE` | 60° | Avoidance zone radius around text hue |
| `CONFIRM_FB_CW` | 210° | Confirm → blue (text is CCW from green) |
| `CONFIRM_FB_CCW` | 60° | Confirm → yellow-green (text is CW from green) |
| `ERROR_FB_CW` | 50° | Error → orange (text is CCW from red) |
| `ERROR_FB_CCW` | 310° | Error → magenta (text is CW from red) |

Code location: `src/shared/utils/confirmColor.ts`

```tsx
import { getStatusColors } from '@shared/utils/confirmColor';
const { confirm: confirmColor, error: errorColor } = getStatusColors(
  hue, saturation, lightness,           // text color (hue used for avoidance)
  bgHue, bgSaturation, bgLightness      // background color (used for contrast)
);
```

**Used in:**
- Password success/error states (`PasswordSettings.tsx`)
- Import success/error feedback (`ExportButtons.tsx`)

### Password Input Labels

**No title labels:** Password flows have no labels above the input. The placeholder text indicates the current step:
- "set password" → "one more time" (new password flow)
- "old password" → "new password" → "new password again" (change flow)
- "saved. lock with esc." (after successful save, with bold sweep animation)

### Password Input Styling

Both LockScreen and PasswordSettings inputs use **identical styling** for consistency:

```tsx
className="w-full px-3 py-2 text-xs font-mono font-bold rounded"
style={{
  backgroundColor: getBackgroundColor(),
  border: `3px solid ${getBorderColor()}`,
  color: getBorderColor(),
  caretColor: textColor,
  outline: 'none',
}}
```

| Property | Value |
|----------|-------|
| Border | `3px solid` |
| Padding | `px-3 py-2` (12px horizontal, 8px vertical) |
| Font | `text-xs` (12px), `font-mono`, `font-bold` |
| Border radius | `rounded` (4px) |
| Width | `w-full` (100%) |

Code locations:
- `src/features/auth/components/LockScreen.tsx` (line ~147)
- `src/features/auth/components/PasswordSettings.tsx` (line ~483)

### ESC vs Click-Outside (Smart Difference)

Both reset the password flow, but with one key UX difference:

| Action | Resets Flow | Focus |
|--------|-------------|-------|
| ESC | Yes | **Keeps focus** (ready to retype) |
| Click outside | Yes | **Blurs** (you clicked away, done with input) |

This is intentional: ESC means "clear and retry", click-outside means "I'm done here".

### Implementation Details

**PasswordSettings handler (capture phase):**
- Always attached (avoids race conditions during state updates)
- Checks `showInput && !isSaving` inside handler, not in useEffect guard
- Calls `e.preventDefault()` when handling, so App.tsx skips

**App.tsx handler (bubble phase):**
- Checks `e.defaultPrevented` first
- Checks zen mode via `zenModeRef.current` (exits zen if true)
- Checks if user is in `<input>` (NOT textarea - editor ESC should lock)
- Checks minizen/narrow states
- Otherwise locks the app

### Testing Checklist

- [ ] Click "change password" → ESC → back to split buttons (no lock)
- [ ] Type old password → ESC → back to split buttons (no lock)
- [ ] At "new password" → ESC → back to "old password" (no lock)
- [ ] At "confirm" → ESC → back to "old password" (no lock)
- [ ] Password saved → ESC → locks app
- [ ] No password, "password" (focused) → ESC → clears input, keeps focus
- [ ] No password, "password" (focused) → click outside → clears input, blurs
- [ ] No password, "one more time" → ESC → back to "password", keeps focus
- [ ] No password, "one more time" → click outside → back to "password", blurs
- [ ] No password, wrong confirm → focused at "password" → ESC → clears, keeps focus
- [ ] Main editor (no panels) → ESC → locks app
- [ ] Rapid click + ESC → consistent behavior (no race condition)
