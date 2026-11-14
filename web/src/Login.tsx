import { useState } from 'react';
import { validateCredentials, type ValidationIssue } from 'calendizer';
import * as accounts from './accounts/accounts.js';
import { issuesFor } from './components/formkit';

type Mode = 'login' | 'register';

/**
 * Signing in and registering, through ./accounts (shared with Decklister and Pyre).
 * Logging in asks for a username or email first: the email of a GAuth account here
 * goes to GAuth (passkeys); a username gets the password field. Registering needs the
 * invite code. `onAuthed` runs once a session cookie is set.
 */
export function Login(props: { onAuthed: () => void; error?: string | null }) {
  const [mode, setMode] = useState<Mode>('login');
  const [step, setStep] = useState<'identify' | 'password'>('identify');
  const [identifier, setIdentifier] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [invite, setInvite] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState<string | null>(props.error ?? null); // form-level (server)
  const [serverField, setServerField] = useState<{ field: string; message: string } | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);

  const v = validateCredentials('register', { username, password, invite, confirm });

  function switchMode(next: Mode) {
    setMode(next);
    setStep('identify');
    setError(null);
    setServerField(null);
    setInvite('');
    setConfirm('');
    setPassword('');
    setAttempted(false);
  }

  function msgs(field: string): ValidationIssue[] {
    const out: ValidationIssue[] = attempted ? issuesFor([...v.errors, ...v.warnings], field) : issuesFor(v.warnings, field);
    if (serverField && serverField.field === field) out.push({ field, message: serverField.message, severity: 'error' });
    return out;
  }

  /** Off to GAuth; the page goes away and comes back signed in. */
  function goToGAuth() {
    accounts.signInWithGAuth(location.pathname + location.search, { retry: true });
  }

  async function run(action: () => Promise<void>) {
    setError(null);
    setServerField(null);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (mode === 'register') {
      setAttempted(true);
      if (!v.ok) return; // client validation blocks the round-trip
      return run(async () => {
        try {
          await accounts.register(username.trim(), password, { invite: invite.trim() });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/username is taken/i.test(message)) return void (setServerField({ field: 'username', message }), setBusy(false));
          if (/invite code/i.test(message)) return void (setServerField({ field: 'invite', message }), setBusy(false));
          throw err;
        }
        props.onAuthed();
      });
    }
    const id = identifier.trim();
    if (step === 'identify') {
      if (!id) return setError('Enter your username or email.');
      if (!id.includes('@')) return setStep('password');
      return run(async () => {
        if ((await accounts.discover(id)) === 'gauth') return goToGAuth();
        throw new Error('No account here uses that email. Log in with your username, or register.');
      });
    }
    if (!password) return setError('Enter your password.');
    return run(async () => {
      const result = await accounts.signInWithPassword(id, password);
      if (result.gauth) return goToGAuth();
      props.onAuthed();
    });
  }

  const canSubmit = !busy && (mode === 'login' || !attempted || v.ok);
  const label = busy ? '…' : mode === 'register' ? 'Create account' : step === 'identify' ? 'Continue' : 'Log in';

  return (
    <div className="auth-screen">
      <form className="auth-card" onSubmit={submit} aria-busy={busy}>
        <h1>Calendizer</h1>
        <p className="tagline">Create a dynamic calendar that just works</p>

        <div className="auth-tabs">
          <button type="button" className={mode === 'login' ? 'on' : ''} disabled={busy} onClick={() => switchMode('login')}>
            Log in
          </button>
          <button type="button" className={mode === 'register' ? 'on' : ''} disabled={busy} onClick={() => switchMode('register')}>
            Register
          </button>
        </div>

        {mode === 'login' ? (
          <>
            <label className="field">
              <span>Username or email</span>
              <input
                type="text"
                name="username"
                value={identifier}
                onChange={(e) => {
                  setIdentifier(e.target.value);
                  if (step === 'password') setStep('identify');
                }}
                autoFocus
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={busy}
              />
            </label>
            {step === 'password' ? (
              <label className="field">
                <span>Password</span>
                <PasswordInput value={password} onChange={setPassword} show={showPw} onToggle={() => setShowPw((s) => !s)} autoComplete="current-password" disabled={busy} autoFocus />
              </label>
            ) : null}
          </>
        ) : (
          <>
            <label className="field">
              <span>Username</span>
              <input
                type="text"
                name="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoFocus
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={busy}
              />
            </label>
            <Msgs items={msgs('username')} />

            <label className="field">
              <span>Password</span>
              <PasswordInput value={password} onChange={setPassword} show={showPw} onToggle={() => setShowPw((s) => !s)} autoComplete="new-password" disabled={busy} />
            </label>
            <Msgs items={msgs('password')} />

            <label className="field">
              <span>Confirm password</span>
              <input
                type={showPw ? 'text' : 'password'}
                name="confirm"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
                disabled={busy}
              />
            </label>
            <Msgs items={msgs('confirm')} />

            <label className="field">
              <span>Invite code</span>
              <input
                type="text"
                name="invite"
                value={invite}
                onChange={(e) => setInvite(e.target.value)}
                autoComplete="off"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                disabled={busy}
              />
            </label>
            <Msgs items={msgs('invite')} />
          </>
        )}

        {error ? (
          <p className="auth-error" role="alert">
            {error}
          </p>
        ) : null}

        <button className="btn" type="submit" disabled={!canSubmit} style={{ width: '100%', marginTop: 8 }}>
          {label}
        </button>
      </form>
    </div>
  );
}

function PasswordInput(p: {
  value: string;
  onChange: (value: string) => void;
  show: boolean;
  onToggle: () => void;
  autoComplete: string;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  return (
    <div className="pw-wrap">
      <input
        type={p.show ? 'text' : 'password'}
        name="password"
        value={p.value}
        onChange={(e) => p.onChange(e.target.value)}
        autoComplete={p.autoComplete}
        autoFocus={p.autoFocus}
        disabled={p.disabled}
      />
      <button type="button" className="pw-toggle" onClick={p.onToggle} aria-pressed={p.show} tabIndex={-1}>
        {p.show ? 'Hide' : 'Show'}
      </button>
    </div>
  );
}

function Msgs({ items }: { items: ValidationIssue[] }) {
  if (!items.length) return null;
  return (
    <div className="field-msgs">
      {items.map((i, n) => (
        <p key={n} className={`field-msg ${i.severity}`}>
          {i.message}
        </p>
      ))}
    </div>
  );
}
