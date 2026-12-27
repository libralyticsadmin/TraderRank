import React, { useState } from 'react';
import { X, ShieldCheck, Mail, Lock, User, CheckCircle2, ArrowRight, Eye, EyeOff } from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { useTranslation } from '../context/LanguageContext.tsx';
import { Broker } from '../../../shared/src/types.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { LanguageSelector } from './LanguageSelector.tsx';

export const AuthModal: React.FC = () => {
  const { isAuthModalOpen, closeAuthModal, authModalTab, login, register } = useAuth();
  const { t, language } = useTranslation();

  const [activeTab, setActiveTab] = useState<'signin' | 'register' | 'forgot'>(authModalTab);
  const [emailOrUser, setEmailOrUser] = useState('');
  const [resetStep, setResetStep] = useState<'request' | 'confirm'>('request');
  const [resetCode, setResetCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showAuthPassword, setShowAuthPassword] = useState(false);
  const [primaryBroker, setPrimaryBroker] = useState<Broker>('Exness');
  const [tradingStyle, setTradingStyle] = useState<'SCALPER' | 'DAY_TRADER' | 'SWING_TRADER' | 'ALGORITHMIC'>('SCALPER');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Sync tab if opened with specific tab
  React.useEffect(() => {
    setActiveTab(authModalTab);
    setResetStep('request');
    setResetCode('');
    setNewPassword('');
    setError(null);
    setSuccessMsg(null);
  }, [authModalTab, isAuthModalOpen]);

  if (!isAuthModalOpen) return null;

  const handleRequestReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    if (!emailOrUser.trim()) {
      setError(
        language === 'ja'
          ? 'ユーザー名またはメールアドレスを入力してください。'
          : language === 'zh'
          ? '请输入您的用户名或邮箱地址。'
          : 'Please enter your username or email address.'
      );
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emailOrUser: emailOrUser.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setError(data.error || 'Could not send reset code.');
      } else {
        setSuccessMsg(
          language === 'ja'
            ? '登録済みのメールアドレスへ6桁のリセットコードを送信しました。'
            : language === 'zh'
            ? '如果账号存在，6位重置验证码已发送至您的注册邮箱。'
            : data.message || 'If an account matches, a 6-digit recovery code has been sent to your email.'
        );
        setResetStep('confirm');
      }
    } catch {
      setError('Network error while requesting password reset.');
    } finally {
      setLoading(false);
    }
  };

  const handleConfirmReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    if (!/^\d{6}$/.test(resetCode.trim())) {
      setError(
        language === 'ja'
          ? '6桁の数字コードを入力してください。'
          : language === 'zh'
          ? '请输入6位数字验证码。'
          : 'Please enter the 6-digit recovery code from your email.'
      );
      return;
    }
    if (newPassword.length < 6) {
      setError(
        language === 'ja'
          ? '新しいパスワードは6文字以上で入力してください。'
          : language === 'zh'
          ? '新密码长度至少需要6个字符。'
          : 'New password must be at least 6 characters.'
      );
      return;
    }
    setLoading(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          emailOrUser: emailOrUser.trim(),
          code: resetCode.trim(),
          newPassword,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setError(data.error || 'Failed to reset password.');
      } else {
        setPassword('');
        setResetCode('');
        setNewPassword('');
        setResetStep('request');
        setActiveTab('signin');
        setSuccessMsg(
          language === 'ja'
            ? 'パスワードが更新されました。新しいパスワードでサインインしてください。'
            : language === 'zh'
            ? '密码已重置成功，请使用新密码登录。'
            : 'Password updated successfully! You can now sign in.'
        );
      }
    } catch {
      setError('Network error while resetting password.');
    } finally {
      setLoading(false);
    }
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await login(emailOrUser, password);
      if (!res.success) {
        setError(res.error || t.auth.signInFailed);
      } else {
        setSuccessMsg(t.auth.signInSuccess);
        setTimeout(() => {
          closeAuthModal();
        }, 500);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await register({
        username,
        email,
        password,
        primaryBroker,
        tradingStyle,
      });

      if (!res.success) {
        setError(res.error || t.auth.registerFailed);
      } else {
        setSuccessMsg(t.auth.registerSuccess);
        setTimeout(() => {
          closeAuthModal();
        }, 600);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.78)',
        backdropFilter: 'blur(10px)',
        zIndex: 10000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '10px 8px',
        animation: 'fadeIn 0.2s ease-out',
      }}
      onClick={closeAuthModal}
    >
      <div
        className="card-panel"
        style={{
          width: '100%',
          maxWidth: '480px',
          maxHeight: '94vh',
          overflowY: 'auto',
          WebkitOverflowScrolling: 'touch',
          background: 'linear-gradient(180deg, #0e1724 0%, #090e18 100%)',
          border: '1px solid rgba(10, 186, 181, 0.35)',
          borderRadius: '18px',
          padding: '22px 18px',
          boxShadow: '0 25px 60px rgba(0, 0, 0, 0.8), 0 0 35px rgba(10, 186, 181, 0.2)',
          position: 'relative',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Bar: Language Selector & Close Button */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
          <LanguageSelector variant="compact" />
          <button
            type="button"
            onClick={closeAuthModal}
            style={{
              background: 'rgba(255, 255, 255, 0.06)',
              border: 'none',
              borderRadius: '8px',
              padding: '6px',
              color: '#94a3b8',
              cursor: 'pointer',
              transition: 'all 0.2s',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.color = '#ffffff')}
            onMouseLeave={(e) => (e.currentTarget.style.color = '#94a3b8')}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {/* Brand Header */}
        <div style={{ textAlign: 'center', marginBottom: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '8px' }}>
            <BrandLogo
              size={36}
              textSize={20}
              onClick={() => {
                closeAuthModal();
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            />
          </div>
          <p style={{ margin: 0, fontSize: '13px', color: '#94a3b8', lineHeight: 1.4 }}>
            {activeTab === 'signin' ? t.auth.signInSubtitle : t.auth.registerSubtitle}
          </p>
        </div>

        {/* Tab Switcher - Unstacked Single Row Side-by-Side */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: '6px',
            background: 'rgba(255, 255, 255, 0.04)',
            borderRadius: '10px',
            padding: '4px',
            marginBottom: '18px',
            border: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <button
            type="button"
            onClick={() => { setActiveTab('signin'); setError(null); }}
            style={{
              padding: '10px 8px',
              border: 'none',
              borderRadius: '7px',
              fontSize: '13px',
              fontWeight: 800,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              transition: 'all 0.2s',
              background: activeTab === 'signin' ? 'linear-gradient(135deg, #0abab5, #00f0ff)' : 'transparent',
              color: activeTab === 'signin' ? '#041c1b' : '#94a3b8',
              boxShadow: activeTab === 'signin' ? '0 2px 10px rgba(10, 186, 181, 0.35)' : 'none',
            }}
          >
            {t.auth.signInTab}
          </button>
          <button
            type="button"
            onClick={() => { setActiveTab('register'); setError(null); }}
            style={{
              padding: '10px 8px',
              border: 'none',
              borderRadius: '7px',
              fontSize: '13px',
              fontWeight: 800,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              transition: 'all 0.2s',
              background: activeTab === 'register' ? 'linear-gradient(135deg, #0abab5, #00f0ff)' : 'transparent',
              color: activeTab === 'register' ? '#041c1b' : '#94a3b8',
              boxShadow: activeTab === 'register' ? '0 2px 10px rgba(10, 186, 181, 0.35)' : 'none',
            }}
          >
            {t.auth.createAccountTab}
          </button>
        </div>

        {/* Error / Success Alerts */}
        {error && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: 'rgba(239, 68, 68, 0.15)',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              color: '#f87171',
              fontSize: '12px',
              marginBottom: '16px',
            }}
          >
            {error}
          </div>
        )}
        {successMsg && (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: '8px',
              background: 'rgba(16, 185, 129, 0.15)',
              border: '1px solid rgba(16, 185, 129, 0.4)',
              color: '#34d399',
              fontSize: '12px',
              marginBottom: '16px',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <CheckCircle2 size={14} /> {successMsg}
          </div>
        )}

        {/* Forms */}
        {activeTab === 'signin' ? (
          <form onSubmit={handleSignIn} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '6px' }}>
                {t.auth.emailOrUsername}
              </label>
              <div style={{ position: 'relative' }}>
                <Mail size={16} color="#64748b" style={{ position: 'absolute', left: '12px', top: '12px' }} />
                <input
                  type="text"
                  placeholder={t.auth.emailOrUsernamePlaceholder}
                  value={emailOrUser}
                  onChange={(e) => setEmailOrUser(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '10px 12px 10px 36px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '13px',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                  autoFocus
                />
              </div>
              <div
                style={{
                  marginTop: '5px',
                  fontSize: '11px',
                  color: /^\d{6,12}$/.test(emailOrUser.trim()) ? '#fbbf24' : '#64748b',
                }}
              >
                {language === 'ja'
                  ? 'TradeRankのメールアドレスまたはユーザー名を入力してください（MT4/MT5の口座番号ではありません）。'
                  : language === 'zh'
                  ? '请输入 TradeRank 邮箱或用户名（不是 MT4/MT5 交易账号）。'
                  : 'Use your TradeRank email or username — not your MT4/MT5 account number.'}
              </div>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8' }}>
                  {t.auth.password}
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('forgot');
                    setResetStep('request');
                    setError(null);
                    setSuccessMsg(null);
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    color: '#00F0FF',
                    fontSize: '11px',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  {language === 'ja' ? 'パスワードをお忘れですか？' : language === 'zh' ? '忘记密码？' : 'Forgot password?'}
                </button>
              </div>
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <Lock size={16} color="#64748b" style={{ position: 'absolute', left: '12px', top: '12px' }} />
                <input
                  type={showAuthPassword ? 'text' : 'password'}
                  placeholder={t.auth.passwordPlaceholder}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '10px 38px 10px 36px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '13px',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowAuthPassword(!showAuthPassword)}
                  aria-label={showAuthPassword ? 'Hide password' : 'Show password'}
                  title={showAuthPassword ? 'Hide password' : 'Show password'}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '4px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: showAuthPassword ? '#0abab5' : '#64748b',
                  }}
                >
                  {showAuthPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              style={{
                marginTop: '6px',
                padding: '12px',
                borderRadius: '8px',
                background: 'linear-gradient(135deg, #0abab5, #00f0ff)',
                color: '#041c1b',
                border: 'none',
                fontWeight: 900,
                fontSize: '14px',
                cursor: loading ? 'wait' : 'pointer',
                boxShadow: '0 4px 15px rgba(10, 186, 181, 0.4)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                transition: 'all 0.2s',
              }}
            >
              {loading ? t.auth.signingIn : t.auth.signInBtn}
              <ArrowRight size={16} />
            </button>
          </form>
        ) : activeTab === 'forgot' ? (
          <form
            onSubmit={resetStep === 'request' ? handleRequestReset : handleConfirmReset}
            style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}
          >
            <div style={{ fontSize: '12.5px', color: '#cbd5e1', lineHeight: 1.5 }}>
              {resetStep === 'request'
                ? language === 'ja'
                  ? '登録済みのユーザー名またはメールアドレスを入力してください。6桁のパスワードリセットコードを送信します。'
                  : language === 'zh'
                  ? '请输入您注册的用户名或邮箱地址，我们将向您的邮箱发送6位重置验证码。'
                  : 'Enter your registered username or email address. We will send a 6-digit recovery code to your email.'
                : language === 'ja'
                ? 'メールに届いた6桁のコードと新しいパスワードを入力してください。'
                : language === 'zh'
                ? '请输入您邮箱收到的6位验证码及新的登录密码。'
                : 'Enter the 6-digit recovery code sent to your email along with your new password.'}
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '6px' }}>
                {t.auth.emailOrUsername}
              </label>
              <div style={{ position: 'relative' }}>
                <Mail size={16} color="#64748b" style={{ position: 'absolute', left: '12px', top: '12px' }} />
                <input
                  type="text"
                  placeholder={t.auth.emailOrUsernamePlaceholder}
                  value={emailOrUser}
                  onChange={(e) => setEmailOrUser(e.target.value)}
                  disabled={resetStep === 'confirm'}
                  style={{
                    width: '100%',
                    padding: '10px 12px 10px 36px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '13px',
                    outline: 'none',
                    boxSizing: 'border-box',
                    opacity: resetStep === 'confirm' ? 0.7 : 1,
                  }}
                  autoFocus
                />
              </div>
            </div>

            {resetStep === 'confirm' && (
              <>
                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '6px' }}>
                    {language === 'ja' ? '6桁のリセットコード' : language === 'zh' ? '6位重置验证码' : '6-Digit Recovery Code'}
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    placeholder="123456"
                    value={resetCode}
                    onChange={(e) => setResetCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    style={{
                      width: '100%',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: 'rgba(255, 255, 255, 0.05)',
                      border: '1px solid rgba(0, 240, 255, 0.3)',
                      color: '#00F0FF',
                      fontSize: '16px',
                      fontWeight: 800,
                      letterSpacing: '6px',
                      textAlign: 'center',
                      outline: 'none',
                      boxSizing: 'border-box',
                    }}
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '6px' }}>
                    {language === 'ja' ? '新しいパスワード (6文字以上)' : language === 'zh' ? '新密码 (至少6位)' : 'New Password (min 6 characters)'}
                  </label>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                    <Lock size={16} color="#64748b" style={{ position: 'absolute', left: '12px', top: '12px' }} />
                    <input
                      type={showAuthPassword ? 'text' : 'password'}
                      placeholder={t.auth.passwordPlaceholder}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      style={{
                        width: '100%',
                        padding: '10px 38px 10px 36px',
                        borderRadius: '8px',
                        background: 'rgba(255, 255, 255, 0.05)',
                        border: '1px solid rgba(255, 255, 255, 0.12)',
                        color: '#ffffff',
                        fontSize: '13px',
                        outline: 'none',
                        boxSizing: 'border-box',
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => setShowAuthPassword(!showAuthPassword)}
                      aria-label={showAuthPassword ? 'Hide password' : 'Show password'}
                      style={{
                        position: 'absolute',
                        right: '10px',
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        padding: '4px',
                        color: showAuthPassword ? '#0abab5' : '#64748b',
                      }}
                    >
                      {showAuthPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                    </button>
                  </div>
                </div>
              </>
            )}

            <button
              type="submit"
              disabled={loading}
              style={{
                marginTop: '4px',
                padding: '12px',
                borderRadius: '8px',
                background: 'linear-gradient(135deg, #0abab5, #00f0ff)',
                color: '#041c1b',
                border: 'none',
                fontWeight: 900,
                fontSize: '14px',
                cursor: loading ? 'wait' : 'pointer',
                boxShadow: '0 4px 15px rgba(10, 186, 181, 0.4)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
              }}
            >
              {loading
                ? (language === 'ja' ? '処理中...' : language === 'zh' ? '处理中...' : 'Processing...')
                : resetStep === 'request'
                ? (language === 'ja' ? 'リセットコードを送信' : language === 'zh' ? '发送重置验证码' : 'Send Recovery Code')
                : (language === 'ja' ? 'パスワードを更新する' : language === 'zh' ? '确认重置密码' : 'Update Password')}
              <ArrowRight size={16} />
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveTab('signin');
                setResetStep('request');
                setError(null);
                setSuccessMsg(null);
              }}
              style={{
                background: 'none',
                border: 'none',
                color: '#94a3b8',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
                padding: '4px',
              }}
            >
              {language === 'ja' ? '← サインインに戻る' : language === 'zh' ? '← 返回登录' : '← Back to Sign In'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleRegister} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '4px' }}>
                {t.auth.username}
              </label>
              <div style={{ position: 'relative' }}>
                <User size={15} color="#64748b" style={{ position: 'absolute', left: '12px', top: '11px' }} />
                <input
                  type="text"
                  placeholder={t.auth.usernamePlaceholder}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '9px 12px 9px 34px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '13px',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                  autoFocus
                />
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '4px' }}>
                {t.auth.emailAddress}
              </label>
              <div style={{ position: 'relative' }}>
                <Mail size={15} color="#64748b" style={{ position: 'absolute', left: '12px', top: '11px' }} />
                <input
                  type="email"
                  placeholder={t.auth.emailPlaceholder}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '9px 12px 9px 34px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '13px',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '4px' }}>
                  {t.auth.primaryBroker}
                </label>
                <select
                  value={primaryBroker}
                  onChange={(e) => setPrimaryBroker(e.target.value as Broker)}
                  style={{
                    width: '100%',
                    padding: '9px 8px',
                    borderRadius: '8px',
                    background: '#131e2d',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '12px',
                    outline: 'none',
                  }}
                >
                  <option value="Exness">Exness</option>
                  <option value="XM">XM Global</option>
                  <option value="XMTrading">XMTrading (Japan)</option>
                  <option value="Axiory">Axiory</option>
                  <option value="Vantage">Vantage</option>
                  <option value="Lirunex">Lirunex</option>
                  <option value="IC_MARKETS">IC Markets</option>
                </select>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '4px' }}>
                  {t.auth.tradingStyle}
                </label>
                <select
                  value={tradingStyle}
                  onChange={(e) => setTradingStyle(e.target.value as any)}
                  style={{
                    width: '100%',
                    padding: '9px 8px',
                    borderRadius: '8px',
                    background: '#131e2d',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '12px',
                    outline: 'none',
                  }}
                >
                  <option value="SCALPER">{t.auth.styleScalper}</option>
                  <option value="DAY_TRADER">{t.auth.styleDayTrader}</option>
                  <option value="SWING_TRADER">{t.auth.styleSwingTrader}</option>
                  <option value="ALGORITHMIC">{t.auth.styleAlgorithmic}</option>
                </select>
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#94a3b8', marginBottom: '4px' }}>
                {t.auth.password}
              </label>
              <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                <Lock size={15} color="#64748b" style={{ position: 'absolute', left: '12px', top: '11px' }} />
                <input
                  type={showAuthPassword ? 'text' : 'password'}
                  placeholder={t.auth.passwordCreatePlaceholder}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  style={{
                    width: '100%',
                    padding: '9px 38px 9px 34px',
                    borderRadius: '8px',
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(255, 255, 255, 0.12)',
                    color: '#ffffff',
                    fontSize: '13px',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowAuthPassword(!showAuthPassword)}
                  aria-label={showAuthPassword ? 'Hide password' : 'Show password'}
                  title={showAuthPassword ? 'Hide password' : 'Show password'}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '4px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: showAuthPassword ? '#0abab5' : '#64748b',
                  }}
                >
                  {showAuthPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              style={{
                marginTop: '6px',
                padding: '12px',
                borderRadius: '8px',
                background: 'linear-gradient(135deg, #0abab5, #00f0ff)',
                color: '#041c1b',
                border: 'none',
                fontWeight: 900,
                fontSize: '14px',
                cursor: loading ? 'wait' : 'pointer',
                boxShadow: '0 4px 15px rgba(10, 186, 181, 0.4)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
              }}
            >
              {loading ? t.auth.registering : t.auth.registerBtn}
              <ArrowRight size={16} />
            </button>
          </form>
        )}

        {/* Security Footer */}
        <div style={{ marginTop: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', fontSize: '11px', color: '#64748b' }}>
          <ShieldCheck size={13} color="#0abab5" />
          <span>{t.auth.securityBadge}</span>
        </div>
      </div>
    </div>
  );
};
