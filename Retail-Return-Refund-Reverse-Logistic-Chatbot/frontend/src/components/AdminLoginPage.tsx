import { useState } from 'react';
import { User, Lock, Eye, EyeOff, ShieldCheck, Loader2, AlertCircle } from 'lucide-react';
import logo from '../assets/square_logo_black.png';
import { adminLogin } from '../services/api';

export const AdminLoginPage = ({ onLogin }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);
    try {
      const res = await adminLogin(username.trim(), password);
      onLogin(res.user);
    } catch (err) {
      setError(err.message || 'Authentication failed.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen w-screen bg-sns-mesh flex items-center justify-center p-4">
      <div className="relative w-full max-w-sm animate-fade-in-up">
        {/* Card */}
        <div className="bg-white/90 backdrop-blur-md rounded-3xl shadow-xl px-8 py-10 flex flex-col items-center gap-6 border border-slate-200/80">
          {/* Logo + badge */}
          <div className="flex flex-col items-center gap-3">
            <div className="relative flex items-center justify-center">
              <img src={logo} alt="SNS Square" className="h-10 w-auto select-none object-contain" draggable={false} />
            </div>
            <div className="flex items-center gap-1.5 bg-blue-50/80 border border-blue-200/80 text-blue-700 text-xs font-semibold px-3 py-1 rounded-full">
              <ShieldCheck size={12} />
              Admin Portal
            </div>
          </div>

          {/* Title */}
          <div className="text-center">
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">Admin Sign In</h1>
            <p className="text-xs text-slate-500 mt-1">Access the Business Configuration Dashboard</p>
          </div>

          {/* Error */}
          {error && (
            <div className="w-full flex items-start gap-2 bg-rose-50 border border-rose-200 text-rose-700 text-xs rounded-xl px-3 py-2.5">
              <AlertCircle size={14} className="mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Form */}
          <form onSubmit={handleSubmit} className="w-full flex flex-col gap-4">
            {/* Email */}
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Email Address</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                  <User size={15} />
                </span>
                <input
                  type="email"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="admin@retail.local"
                  autoComplete="email"
                  className="w-full pl-9 pr-4 py-2.5 text-sm bg-slate-50/80 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition placeholder:text-slate-400 text-slate-900"
                  disabled={isLoading}
                />
              </div>
            </div>

            {/* Password */}
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-700">Password</label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                  <Lock size={15} />
                </span>
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  autoComplete="current-password"
                  className="w-full pl-9 pr-10 py-2.5 text-sm bg-slate-50/80 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500 transition placeholder:text-slate-400 text-slate-900"
                  disabled={isLoading}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 transition cursor-pointer"
                  tabIndex={-1}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            {/* Submit */}
            <button
              type="submit"
              disabled={isLoading}
              className="w-full flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 text-white font-semibold text-sm py-2.5 rounded-xl transition-all duration-150 shadow-sm cursor-pointer disabled:cursor-not-allowed mt-1"
            >
              {isLoading ? (
                <>
                  <Loader2 size={15} className="animate-spin" />
                  Signing in…
                </>
              ) : (
                <>
                  <ShieldCheck size={15} />
                  Sign In as Admin
                </>
              )}
            </button>
          </form>

          {/* Back link */}
          <button
            onClick={() => { window.history.pushState(null, '', '/'); window.dispatchEvent(new PopStateEvent('popstate')); }}
            className="text-xs text-slate-500 hover:text-blue-600 transition cursor-pointer underline-offset-2 hover:underline"
          >
            ← Back to Agent Login
          </button>
        </div>
      </div>
    </div>
  );
};
