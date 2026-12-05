// AccountEditor.jsx — self-service contact details and password change.
//
// Registration data is immutable at signup, but a patient who changes phone
// number or email must be able to correct it, otherwise every confirmation and
// reminder keeps going to a dead handset. Changing a contact field therefore
// requires the current password and is confirmed on the new channel.
import React, { useEffect, useState } from 'react';
import { useApp } from '../store.jsx';
import { api } from '../lib/api.js';
import { Button, Field, Icon, Input, Modal, Select } from './ui.jsx';

const AGE_GROUPS = ['18-29', '30-45', '46-60', '60+'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9]{10}$/;

function EditProfileModal({ open, onClose }) {
  const { user, applyUser, toast } = useApp();
  const [form, setForm] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setBusy(false);
    setForm({
      name: user?.name || '',
      email: user?.email || '',
      phone: user?.phone || '',
      ageGroup: user?.ageGroup || '',
      preferredLanguage: user?.preferredLanguage || 'en',
      currentPassword: '',
    });
  }, [open, user]);

  const set = (key) => (event) => setForm((current) => ({ ...current, [key]: event.target.value }));

  const email = String(form?.email || '').trim().toLowerCase();
  const phone = String(form?.phone || '').trim();
  const contactChanged =
    Boolean(form) &&
    (email !== String(user?.email || '').toLowerCase() || phone !== String(user?.phone || ''));

  async function submit(event) {
    event.preventDefault();
    if (!form) return;
    setError(null);

    if (form.name.trim().length < 2) {
      setError('Enter your full name.');
      return;
    }
    if (email && !EMAIL_RE.test(email)) {
      setError('Enter a valid email address.');
      return;
    }
    if (phone && !PHONE_RE.test(phone)) {
      setError('Enter a 10-digit phone number.');
      return;
    }
    if (contactChanged && !form.currentPassword) {
      setError('Enter your current password to change your email or phone.');
      return;
    }

    const payload = {};
    if (form.name.trim() !== user?.name) payload.name = form.name.trim();
    if (email !== String(user?.email || '').toLowerCase()) payload.email = email;
    if (phone !== String(user?.phone || '').trim()) payload.phone = phone;
    if ((form.ageGroup || null) !== (user?.ageGroup || null)) payload.ageGroup = form.ageGroup || null;
    if (form.preferredLanguage !== (user?.preferredLanguage || 'en')) {
      payload.preferredLanguage = form.preferredLanguage;
    }
    if (Object.keys(payload).length === 0) {
      setError('Nothing to update yet.');
      return;
    }
    if (payload.email || payload.phone) payload.currentPassword = form.currentPassword;

    setBusy(true);
    try {
      const result = await api.updateProfile(payload);
      applyUser(result.user);
      toast(
        payload.email || payload.phone
          ? 'Contact details updated. A confirmation is on its way to the new channels.'
          : 'Profile updated.',
        'ok',
      );
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Edit contact details">
      {!form ? null : (
        <form onSubmit={submit} noValidate>
          {error && (
            <div className="error-note compact" role="alert">
              <Icon name="alert" size={15} />
              <p>{error}</p>
            </div>
          )}
          <Field label="Full name">
            <Input value={form.name} onChange={set('name')} autoComplete="name" maxLength={120} />
          </Field>
          <div className="field-row">
            <Field label="Email">
              <Input
                type="email"
                value={form.email}
                onChange={set('email')}
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field label="Phone (10 digits)">
              <Input
                value={form.phone}
                onChange={(e) =>
                  setForm((current) => ({
                    ...current,
                    phone: e.target.value.replace(/\D/g, '').slice(0, 10),
                  }))
                }
                inputMode="numeric"
                autoComplete="tel"
                maxLength={10}
              />
            </Field>
          </div>
          <div className="field-row">
            <Field label="Age group">
              <Select value={form.ageGroup} onChange={set('ageGroup')}>
                <option value="">Not specified</option>
                {AGE_GROUPS.map((group) => (
                  <option key={group} value={group}>{group}</option>
                ))}
              </Select>
            </Field>
            <Field label="Preferred language">
              <Select value={form.preferredLanguage} onChange={set('preferredLanguage')}>
                <option value="en">English</option>
                <option value="kn">ಕನ್ನಡ (Kannada)</option>
              </Select>
            </Field>
          </div>

          {contactChanged && (
            <Field
              label="Current password"
              hint="Required because email and phone are where every confirmation and reminder is delivered."
            >
              <Input
                type="password"
                value={form.currentPassword}
                onChange={set('currentPassword')}
                autoComplete="current-password"
              />
            </Field>
          )}

          <p className="muted small">
            Booking confirmations and camp reminders go to the email and phone stored on this
            account. Changing either field sends a confirmation to the new channel.
          </p>

          <div className="modal-foot">
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" loading={busy}>Save changes</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function ChangePasswordModal({ open, onClose }) {
  const { toast } = useApp();
  const [form, setForm] = useState({ current: '', next: '', confirm: '' });
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm({ current: '', next: '', confirm: '' });
    setError(null);
    setBusy(false);
  }, [open]);

  const set = (key) => (event) => setForm((current) => ({ ...current, [key]: event.target.value }));

  async function submit(event) {
    event.preventDefault();
    setError(null);
    if (!form.current) {
      setError('Enter your current password.');
      return;
    }
    if (form.next.length < 8) {
      setError('Use a password of at least 8 characters.');
      return;
    }
    if (!/[A-Za-z]/.test(form.next) || !/[0-9]/.test(form.next)) {
      setError('Use at least one letter and one number.');
      return;
    }
    if (form.next !== form.confirm) {
      setError('The two new passwords do not match.');
      return;
    }
    if (form.next === form.current) {
      setError('Choose a password different from the current one.');
      return;
    }

    setBusy(true);
    try {
      await api.changePassword({ currentPassword: form.current, newPassword: form.next });
      toast('Password updated. Use the new one next time you sign in.', 'ok');
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Change password">
      <form onSubmit={submit} noValidate>
        {error && (
          <div className="error-note compact" role="alert">
            <Icon name="alert" size={15} />
            <p>{error}</p>
          </div>
        )}
        <Field label="Current password">
          <Input
            type="password"
            value={form.current}
            onChange={set('current')}
            autoComplete="current-password"
          />
        </Field>
        <Field label="New password" hint="At least 8 characters, with a letter and a number.">
          <Input
            type="password"
            value={form.next}
            onChange={set('next')}
            autoComplete="new-password"
          />
        </Field>
        <Field label="Confirm new password">
          <Input
            type="password"
            value={form.confirm}
            onChange={set('confirm')}
            autoComplete="new-password"
          />
        </Field>
        <p className="muted small">
          Passwords are stored as bcrypt hashes — nobody at CHSC can read them. A security alert is
          emailed to <strong>your registered address</strong> after the change.
        </p>
        <div className="modal-foot">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={busy}>Update password</Button>
        </div>
      </form>
    </Modal>
  );
}

/** Two buttons that belong inside the Settings account card. */
export default function AccountEditor() {
  const [modal, setModal] = useState(null);
  return (
    <>
      <div className="row-actions">
        <Button size="sm" variant="ghost" icon="user" onClick={() => setModal('profile')}>
          Edit contact details
        </Button>
        <Button size="sm" variant="ghost" icon="shield" onClick={() => setModal('password')}>
          Change password
        </Button>
      </div>
      <EditProfileModal open={modal === 'profile'} onClose={() => setModal(null)} />
      <ChangePasswordModal open={modal === 'password'} onClose={() => setModal(null)} />
    </>
  );
}
