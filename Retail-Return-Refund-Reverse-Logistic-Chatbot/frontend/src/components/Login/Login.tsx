import { useState, useEffect, type FormEvent } from 'react';
import { usePortalAuth } from '../../auth/AuthContext';
import { ROLE_ROUTES } from '../../auth/roles';
import './Login.css';

interface LoginProps {
  onNavigate: (path: string) => void;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function Login({ onNavigate }: LoginProps) {
  const { isAuthenticated, user, isLoading, login } = usePortalAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [formError, setFormError] = useState('');

  useEffect(() => {
    if (isAuthenticated && user) {
      onNavigate(ROLE_ROUTES[user.role]);
    }
  }, [isAuthenticated, user, onNavigate]);

  const validate = (): boolean => {
    let valid = true;
    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setEmailError('Email address is required.');
      valid = false;
    } else if (!EMAIL_PATTERN.test(trimmedEmail)) {
      setEmailError('Enter a valid email address.');
      valid = false;
    } else {
      setEmailError('');
    }

    if (!password) {
      setPasswordError('Password is required.');
      valid = false;
    } else {
      setPasswordError('');
    }

    return valid;
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setFormError('');
    if (!validate()) return;

    try {
      const signedInUser = await login(email.trim(), password);
      onNavigate(ROLE_ROUTES[signedInUser.role]);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid credentials. Please try again.';
      setFormError(message);
    }
  };

  return (
    <main className="login-page">
      <section className="login-card" aria-labelledby="portal-login-heading">
        <div className="login-brand">
          <div className="login-logo" aria-hidden="true">RL</div>
          <div>
            <h1 id="portal-login-heading" className="login-title">Operations Portal</h1>
            <p className="login-subtitle">Sign in with your assigned staff email</p>
          </div>
        </div>

        <form className="login-form" onSubmit={handleSubmit} noValidate>
          {formError && (
            <div className="login-alert" role="alert">
              {formError}
            </div>
          )}

          <div className="login-field">
            <label htmlFor="portal-email" className="login-label">Work Email</label>
            <input
              id="portal-email"
              name="email"
              type="email"
              autoComplete="email"
              className="login-input"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (emailError) setEmailError('');
              }}
              aria-invalid={Boolean(emailError)}
              aria-describedby={emailError ? 'portal-email-error' : undefined}
              placeholder="name@retail.local"
              disabled={isLoading}
              required
            />
            {emailError && (
              <p id="portal-email-error" className="login-field-error" role="alert">
                {emailError}
              </p>
            )}
          </div>

          <div className="login-field">
            <label htmlFor="portal-password" className="login-label">Password</label>
            <input
              id="portal-password"
              name="password"
              type="password"
              autoComplete="current-password"
              className="login-input"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (passwordError) setPasswordError('');
              }}
              aria-invalid={Boolean(passwordError)}
              aria-describedby={passwordError ? 'portal-password-error' : undefined}
              placeholder="Enter your password"
              disabled={isLoading}
              required
            />
            {passwordError && (
              <p id="portal-password-error" className="login-field-error" role="alert">
                {passwordError}
              </p>
            )}
          </div>

          <button type="submit" className="login-submit" disabled={isLoading}>
            {isLoading ? 'Signing in...' : 'Sign In'}
          </button>
        </form>

        <div className="login-footer">
          Your role is resolved automatically from your email address (Delivery Agent, Warehouse, QC, Accountants, or Seller).
        </div>
      </section>
    </main>
  );
}
