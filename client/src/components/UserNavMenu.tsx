import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { User, Settings, LogOut, ChevronDown, ShieldCheck, Users, LayoutDashboard, Trash2, AlertTriangle, Loader2 } from 'lucide-react';
import { useAuth } from '../context/AuthContext.tsx';
import { useTranslation } from '../context/LanguageContext.tsx';
import { TraderAvatar } from './TraderAvatar.tsx';
import { useTraderStats } from '../hooks/useTraderStats.ts';

interface UserNavMenuProps {
  onOpenConnectWizard?: () => void;
  onOpenAffiliateModal?: () => void;
  onOpenMyDashboard?: () => void;
}

export const UserNavMenu: React.FC<UserNavMenuProps> = ({
  onOpenConnectWizard,
  onOpenAffiliateModal,
  onOpenMyDashboard,
}) => {
  const { user, isAuthenticated, openAuthModal, openProfileModal, logout, deleteAccount } = useAuth();
  const { t, language } = useTranslation();
  const { getTraderStats } = useTraderStats();
  const [menuOpen, setMenuOpen] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [confirmUsername, setConfirmUsername] = useState('');
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);

  // Close dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  if (!isAuthenticated || !user) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        <button
          onClick={() => openAuthModal('signin')}
          style={{
            background: 'linear-gradient(135deg, rgba(10, 186, 181, 0.15) 0%, rgba(0, 240, 255, 0.08) 100%)',
            border: '1px solid rgba(10, 186, 181, 0.45)',
            color: 'var(--tiffany-light, #81d8d0)',
            padding: '7px 14px',
            borderRadius: '8px',
            fontSize: '12px',
            fontWeight: 800,
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            whiteSpace: 'nowrap',
            transition: 'all 0.2s',
            boxShadow: '0 0 14px rgba(10, 186, 181, 0.15)',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.background = 'linear-gradient(135deg, rgba(10, 186, 181, 0.25) 0%, rgba(0, 240, 255, 0.2) 100%)';
            e.currentTarget.style.boxShadow = '0 0 18px rgba(10, 186, 181, 0.35)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = 'linear-gradient(135deg, rgba(10, 186, 181, 0.15) 0%, rgba(0, 240, 255, 0.08) 100%)';
            e.currentTarget.style.boxShadow = '0 0 14px rgba(10, 186, 181, 0.15)';
          }}
        >
          <User size={14} color="#0abab5" />
          <span>{t.auth.signInRegisterNav}</span>
        </button>
      </div>
    );
  }

  return (
    <div ref={menuRef} style={{ position: 'relative', zIndex: menuOpen ? 5000 : 'auto' }}>
      {(() => {
        const canonical = getTraderStats({
          accountNumber: user.accountNumber,
          userId: user.id,
          username: user.username,
        });
        const effectiveLevel = canonical ? canonical.level : user.level;
        const effectiveAvatarUrl = user.avatarUrl || canonical?.avatarUrl;
        const effectiveAvatarSymbol = user.avatarSymbol || canonical?.avatarSymbol;
        return (
          <button
            onClick={() => setMenuOpen(!menuOpen)}
            style={{
              background: 'rgba(255, 255, 255, 0.06)',
              border: '1px solid rgba(10, 186, 181, 0.35)',
              borderRadius: '10px',
              padding: '4px 10px 4px 6px',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              cursor: 'pointer',
              transition: 'all 0.2s',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'rgba(10, 186, 181, 0.12)';
              e.currentTarget.style.borderColor = 'var(--tiffany, #0abab5)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
              e.currentTarget.style.borderColor = 'rgba(10, 186, 181, 0.35)';
            }}
          >
            <TraderAvatar username={user.username} symbol={effectiveAvatarSymbol} avatarUrl={effectiveAvatarUrl} size={28} />
            <div style={{ textAlign: 'left', display: 'flex', flexDirection: 'column' }}>
              <span style={{ fontSize: '12px', fontWeight: 800, color: '#ffffff', lineHeight: 1.2 }}>
                {user.username}
              </span>
              <span style={{ fontSize: '9px', fontWeight: 700, color: 'var(--tiffany, #0abab5)', lineHeight: 1 }}>
                Lv. {effectiveLevel} {user.tradingStyle || 'Pro'}
              </span>
            </div>
            <ChevronDown size={14} color="#94a3b8" />
          </button>
        );
      })()}

      {/* Dropdown Menu */}
      {menuOpen && (
        <div
          style={{
            position: 'absolute',
            top: 'calc(100% + 8px)',
            right: 0,
            width: '230px',
            maxWidth: 'calc(100vw - 24px)',
            background: 'linear-gradient(180deg, #101927 0%, #080d15 100%)',
            border: '1px solid rgba(10, 186, 181, 0.35)',
            borderRadius: '14px',
            padding: '8px',
            boxShadow: '0 15px 35px rgba(0, 0, 0, 0.8), 0 0 20px rgba(10, 186, 181, 0.2)',
            zIndex: 5100,
            animation: 'fadeIn 0.15s ease-out',
          }}
        >
          {/* Header Summary */}
          <div style={{ padding: '8px 10px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', marginBottom: '4px' }}>
            <div style={{ fontSize: '13px', fontWeight: 800, color: '#ffffff' }}>{user.username}</div>
            <div style={{ fontSize: '11px', color: '#848E9C', marginTop: '2px' }}>{user.email}</div>
          </div>

          {onOpenMyDashboard && (
            <button
              onClick={() => { setMenuOpen(false); onOpenMyDashboard(); }}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '9px 12px',
                background: 'rgba(0, 240, 255, 0.08)',
                border: '1px solid rgba(0, 240, 255, 0.25)',
                borderRadius: '8px',
                color: '#00F0FF',
                fontSize: '12px',
                fontWeight: 800,
                cursor: 'pointer',
                textAlign: 'left',
                marginBottom: '4px',
                transition: 'background 0.15s',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(0, 240, 255, 0.18)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'rgba(0, 240, 255, 0.08)')}
            >
              <LayoutDashboard size={15} color="#00F0FF" />
              <span>{t.nav.myDashboard}</span>
            </button>
          )}

          <button
            onClick={() => { setMenuOpen(false); openProfileModal(); }}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              background: 'transparent',
              border: 'none',
              borderRadius: '8px',
              color: '#f1f5f9',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer',
              textAlign: 'left',
              transition: 'background 0.15s',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(10, 186, 181, 0.15)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <Settings size={15} color="#0abab5" />
            <span>{t.auth.editProfileNav}</span>
          </button>

          {onOpenConnectWizard && (
            <button
              onClick={() => { setMenuOpen(false); onOpenConnectWizard(); }}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '9px 12px',
                background: 'transparent',
                border: 'none',
                borderRadius: '8px',
                color: '#f1f5f9',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
                textAlign: 'left',
                transition: 'background 0.15s',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(10, 186, 181, 0.15)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <ShieldCheck size={15} color="#0abab5" />
              <span>{t.auth.connectBrokerNav}</span>
            </button>
          )}

          {onOpenAffiliateModal && (
            <button
              onClick={() => { setMenuOpen(false); onOpenAffiliateModal(); }}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '9px 12px',
                background: 'transparent',
                border: 'none',
                borderRadius: '8px',
                color: '#00F0FF',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
                textAlign: 'left',
                transition: 'background 0.15s',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(0, 240, 255, 0.15)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              <Users size={15} color="#00F0FF" />
              <span>Invite Friends (+500 XP)</span>
            </button>
          )}

          <div style={{ height: '1px', background: 'rgba(255, 255, 255, 0.08)', margin: '4px 0' }}></div>

          <button
            onClick={() => { setMenuOpen(false); logout(); }}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              background: 'transparent',
              border: 'none',
              borderRadius: '8px',
              color: '#94a3b8',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer',
              textAlign: 'left',
              transition: 'background 0.15s',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <LogOut size={15} color="#94a3b8" />
            <span>{t.auth.signOutNav}</span>
          </button>

          <button
            onClick={() => { setMenuOpen(false); setConfirmUsername(''); setDeleteError(''); setShowDeleteModal(true); }}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              padding: '9px 12px',
              background: 'transparent',
              border: 'none',
              borderRadius: '8px',
              color: '#ef4444',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer',
              textAlign: 'left',
              marginTop: '2px',
              transition: 'background 0.15s',
            }}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(239, 68, 68, 0.15)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            <Trash2 size={15} color="#ef4444" />
            <span>{language === 'ja' ? 'アカウント削除' : language === 'zh' ? '注销账户' : 'Delete Account'}</span>
          </button>
        </div>
      )}

      {showDeleteModal && typeof document !== 'undefined' && createPortal(
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 999999,
            background: 'rgba(8, 11, 17, 0.85)',
            backdropFilter: 'blur(6px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !isDeleting) {
              setShowDeleteModal(false);
              setConfirmUsername('');
              setDeleteError('');
            }
          }}
        >
          <div
            style={{
              maxWidth: '460px',
              width: '100%',
              background: '#0d131f',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              boxShadow: '0 20px 40px rgba(0, 0, 0, 0.6), 0 0 30px rgba(239, 68, 68, 0.15)',
              borderRadius: '16px',
              padding: '24px',
              color: '#f8fafc',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
              <div
                style={{
                  width: '40px',
                  height: '40px',
                  borderRadius: '10px',
                  background: 'rgba(239, 68, 68, 0.15)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#ef4444',
                }}
              >
                <AlertTriangle size={22} />
              </div>
              <div>
                <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: '#f8fafc' }}>
                  {language === 'ja' ? 'アカウントの完全削除' : language === 'zh' ? '永久注销账户' : 'Permanently Delete Account'}
                </h3>
                <span style={{ fontSize: '12px', color: '#94a3b8' }}>
                  User: <strong style={{ color: '#00F0FF' }}>@{user.username}</strong>
                </span>
              </div>
            </div>

            <p style={{ fontSize: '13px', lineHeight: 1.6, color: '#cbd5e1', margin: '0 0 16px' }}>
              {language === 'ja' ? (
                <>
                  この操作により、プロフィール、連携中のすべてのブローカー口座、認証情報、ランキング履歴が<strong>完全に抹消</strong>されます。
                  <br />
                  <span style={{ color: '#fca5a5' }}>
                    削除後、同じユーザー名やメールアドレスで新規登録が可能になります。この操作は取り消せません。
                  </span>
                </>
              ) : language === 'zh' ? (
                <>
                  此操作将<strong>彻底注销</strong>您的 TradeRank 账户，清除个人资料、所有绑定的实盘账户凭证及天梯排位历史。
                  <br />
                  <span style={{ color: '#fca5a5' }}>
                    注销后，该用户名和邮箱将立即可用于重新注册。此操作不可逆。
                  </span>
                </>
              ) : (
                <>
                  This will <strong>permanently purge</strong> your profile, disconnect and remove all linked broker credentials, and erase your competitive leaderboard history.
                  <br />
                  <span style={{ color: '#fca5a5' }}>
                    Your username and email will become immediately available for fresh registration. This action cannot be undone.
                  </span>
                </>
              )}
            </p>

            {(user as any).isBenchmark || (user as any).isProtected ? (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: '8px',
                  background: 'rgba(0, 240, 255, 0.1)',
                  border: '1px solid rgba(0, 240, 255, 0.3)',
                  color: '#00F0FF',
                  fontSize: '12px',
                  lineHeight: 1.5,
                  marginBottom: '16px',
                }}
              >
                🔒 <strong>Protected Benchmark Account:</strong> This verified benchmark competitor cannot be deleted.
              </div>
            ) : (
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#94a3b8', marginBottom: '6px' }}>
                  {language === 'ja'
                    ? `確認のため、ユーザー名（${user.username}）を入力してください：`
                    : language === 'zh'
                    ? `请输入您的用户名（${user.username}）以确认注销：`
                    : `To confirm, please type your username (${user.username}):`}
                </label>
                <input
                  type="text"
                  value={confirmUsername}
                  onChange={(e) => setConfirmUsername(e.target.value)}
                  placeholder={user.username}
                  disabled={isDeleting}
                  autoComplete="off"
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    background: 'rgba(0, 0, 0, 0.4)',
                    border: confirmUsername.trim().toLowerCase() === user.username.toLowerCase()
                      ? '1px solid rgba(239, 68, 68, 0.8)'
                      : '1px solid rgba(255, 255, 255, 0.15)',
                    borderRadius: '8px',
                    color: '#ffffff',
                    fontSize: '13px',
                    boxSizing: 'border-box',
                    outline: 'none',
                    transition: 'border-color 0.2s',
                  }}
                />
                {confirmUsername.trim().length > 0 && (
                  <div
                    style={{
                      marginTop: '6px',
                      fontSize: '11px',
                      fontWeight: 600,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '4px',
                      color: confirmUsername.trim().toLowerCase() === user.username.toLowerCase() ? '#34d399' : '#f59e0b',
                    }}
                  >
                    {confirmUsername.trim().toLowerCase() === user.username.toLowerCase()
                      ? '✓ Username matches. You can now permanently delete.'
                      : `Enter "${user.username}" to enable deletion`}
                  </div>
                )}
              </div>
            )}

            {deleteError && (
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
                {deleteError}
              </div>
            )}

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                autoFocus
                onClick={() => { setShowDeleteModal(false); setConfirmUsername(''); setDeleteError(''); }}
                disabled={isDeleting}
                style={{
                  padding: '9px 18px',
                  borderRadius: '8px',
                  background: 'rgba(255, 255, 255, 0.08)',
                  border: '1px solid rgba(255, 255, 255, 0.15)',
                  color: '#cbd5e1',
                  fontSize: '13px',
                  fontWeight: 700,
                  cursor: isDeleting ? 'not-allowed' : 'pointer',
                }}
              >
                {language === 'ja' ? 'キャンセル' : language === 'zh' ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                onClick={async () => {
                  const isProtected = (user as any).isBenchmark || (user as any).isProtected;
                  if (confirmUsername.trim().toLowerCase() !== user.username.toLowerCase() || isProtected) return;
                  setIsDeleting(true);
                  setDeleteError('');
                  const res = await deleteAccount();
                  if (!res.success) {
                    setDeleteError(res.error || 'Failed to delete account');
                    setIsDeleting(false);
                  } else {
                    setShowDeleteModal(false);
                    setConfirmUsername('');
                  }
                }}
                disabled={confirmUsername.trim().toLowerCase() !== user.username.toLowerCase() || (user as any).isBenchmark || (user as any).isProtected || isDeleting}
                style={{
                  padding: '9px 20px',
                  borderRadius: '8px',
                  background: '#ef4444',
                  border: 'none',
                  color: '#ffffff',
                  fontSize: '13px',
                  fontWeight: 800,
                  cursor: (confirmUsername.trim().toLowerCase() !== user.username.toLowerCase() || (user as any).isBenchmark || (user as any).isProtected || isDeleting) ? 'not-allowed' : 'pointer',
                  opacity: (confirmUsername.trim().toLowerCase() !== user.username.toLowerCase() || (user as any).isBenchmark || (user as any).isProtected || isDeleting) ? 0.4 : 1,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  boxShadow: (confirmUsername.trim().toLowerCase() === user.username.toLowerCase() && !(user as any).isBenchmark && !(user as any).isProtected) ? '0 4px 14px rgba(239, 68, 68, 0.4)' : 'none',
                  transition: 'opacity 0.2s, box-shadow 0.2s',
                }}
              >
                {isDeleting ? (
                  <>
                    <Loader2 size={15} className="animate-spin" />
                    <span>{language === 'ja' ? '削除中...' : language === 'zh' ? '正在删除...' : 'Deleting Account...'}</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={15} />
                    <span>{language === 'ja' ? '完全に削除する' : language === 'zh' ? '确认永久注销' : 'Yes, Permanently Delete'}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
