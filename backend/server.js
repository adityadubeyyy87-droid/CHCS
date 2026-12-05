/* ============================================================================
 * COMMUNITY HEALTH SCREENING CAMP SCHEDULER (CHSC)
 * Express.js + Socket.io + MySQL 8 backend
 * CMRIT Bengaluru · Department of Information Science & Engineering
 *
 * Architectural highlights
 *  - Pessimistic row locking (SELECT ... FOR UPDATE) for zero overbooking
 *  - Atomic cancellation → FIFO waitlist promotion in one ACID transaction
 *  - Deterministic interval partitioning for automatic slot generation
 *  - Rule-based statistical Capacity Advisor (not black-box ML)
 *  - node-cron reminder sweep (24h + 2h)
 *  - Sandbox SMS/Email gateway with live Socket.io interception
 *  - DPDP Act-aligned data minimisation and right-to-erasure endpoint
 * ========================================================================== */

require('dotenv').config();

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cors = require('cors');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cron = require('node-cron');
const { Server } = require('socket.io');

// Optional: inline ticket QR in HTML email. If the package is unavailable the
// email still ships with the booking ID, reference and navigation links.
let QRCode = null;
try {
  QRCode = require('qrcode');
} catch {
  QRCode = null;
}

const { schemas, validateBody, validateQuery, issuesOf } = require('./lib/validation');
const { parsePagination, buildPagination } = require('./lib/pagination');
const { createLimiters } = require('./lib/limits');
const { createProviders } = require('./lib/providers');
const remindersEngine = require('./lib/reminders');
const {
  buildMapsUrl,
  buildTicketQrPayload,
  extractTicketToken,
  publicBaseUrl,
  buildShortNavigationUrl,
} = require('./lib/maps');
const { buildMessages } = require('./lib/messages');
const { providerReadiness, evaluateCamp, isoDate } = require('./lib/readiness');
const { dbConnectionOptions } = require('./lib/db-config');
const { decrementBookedCount } = require('./lib/seat-counts');
const {
  parseTrustProxy,
  buildCsp,
  redactRecipient,
  redactNotificationForSocket,
  limitSocketPayload,
} = require('./lib/security');
const {
  validPushEndpoint,
  parsePushSubscription,
  loadPushSubscriptions,
  prunePushSubscriptions,
  publicPushDevice,
} = require('./lib/push');

const PORT = Number(process.env.PORT || 4000);
const HOST = String(process.env.HOST || '').trim() || undefined;
const JWT_SECRET = String(process.env.JWT_SECRET || '').trim();
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is required. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
}
const JWT_EXPIRES = process.env.JWT_EXPIRES || '12h';
const FRONTEND_ORIGIN =
  process.env.FRONTEND_ORIGIN || 'http://localhost:5173,http://127.0.0.1:5173,http://localhost:4000,http://127.0.0.1:4000';

/**
 * The service's own public origin. A Vite build emits `<script crossorigin>`
 * and `<link crossorigin>`, so the browser sends an `Origin` header even for
 * same-origin assets. If that origin is missing from the allow-list the CORS
 * middleware answers 403 and the SPA renders a blank page. Hosts publish their
 * own URL in an environment variable, so trust that instead of guessing.
 */
function selfOrigins(env = process.env) {
  const hosts = [
    env.RAILWAY_PUBLIC_DOMAIN,
    env.RENDER_EXTERNAL_HOSTNAME,
    env.PUBLIC_DOMAIN,
  ]
    .map((value) => String(value || '').trim())
    .filter(Boolean);
  return hosts.flatMap((host) => {
    const clean = host.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return [`https://${clean}`, `http://${clean}`];
  });
}

const ALLOWED_ORIGINS = Array.from(
  new Set([
    ...FRONTEND_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean),
    ...selfOrigins(),
  ]),
);
const ALPHA_MAX = Number(process.env.ALPHA_MAX || 0.25);
const ALLOW_DESTRUCTIVE_SLOT_REBUILD =
  String(process.env.ALLOW_DESTRUCTIVE_SLOT_REBUILD || '').toLowerCase() === 'true';

/** Bounded integer environment settings for seat holds and expiry sweeps. */
function boundedIntEnv(name, fallback, min, max) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
const BOOKING_HOLD_MINUTES = boundedIntEnv('BOOKING_HOLD_MINUTES', 10, 1, 1440);
const PROMOTION_HOLD_MINUTES = boundedIntEnv('PROMOTION_HOLD_MINUTES', 15, 1, 1440);
const HOLD_EXPIRY_BATCH_SIZE = boundedIntEnv('HOLD_EXPIRY_BATCH_SIZE', 100, 1, 1000);
const HOLD_EXPIRY_CRON = String(process.env.HOLD_EXPIRY_CRON || '* * * * *');
const ACTIVE_BOOKING_STATUSES = ['HELD', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED'];

/**
 * Camp service catalogue. Service options are derived from the camp's type;
 * nothing here is a clinical diagnosis, just the checklist of tests delivered.
 */
const CAMP_TYPES = ['GENERAL', 'EYE', 'DENTAL', 'BLOOD_DONATION', 'MATERNAL'];
const SERVICES_BY_TYPE = {
  GENERAL: ['BP', 'Blood Sugar', 'BMI', 'ECG'],
  EYE: ['Vision Test', 'Refraction', 'Fundus Exam'],
  DENTAL: ['Dental Check-up', 'Scaling', 'Oral Hygiene Advice'],
  BLOOD_DONATION: ['Registration', 'Haemoglobin Check', 'BP Screening', 'Donation'],
  MATERNAL: ['BP', 'Blood Sugar', 'Weight Check', 'Counselling'],
};
const DEFAULT_CHECKLIST = [
  'Confirm doctor availability',
  'Arrange transport',
  'Print registers',
  'Verify venue and permissions',
  'Prepare consumables',
];
const CAMP_TEMPLATES = [
  { id: 'general', type: 'GENERAL', title: 'General Health Camp', slotDurationMins: 30, totalCapacity: 96, physicalCapacity: 80, services: SERVICES_BY_TYPE.GENERAL, checklist: DEFAULT_CHECKLIST, descriptionEn: 'Free BP, blood sugar, BMI and ECG screening.' },
  { id: 'eye', type: 'EYE', title: 'Eye Screening Camp', slotDurationMins: 20, totalCapacity: 120, physicalCapacity: 100, services: SERVICES_BY_TYPE.EYE, checklist: ['Confirm eye doctor availability', 'Arrange vision charts', 'Print registers', 'Prepare trial lens set'], descriptionEn: 'Vision testing, refraction and fundus examination.' },
  { id: 'blood', type: 'BLOOD_DONATION', title: 'Blood Donation Drive', slotDurationMins: 15, totalCapacity: 160, physicalCapacity: 120, services: SERVICES_BY_TYPE.BLOOD_DONATION, checklist: ['Confirm phlebotomy team', 'Arrange transport', 'Print donor registers', 'Verify refreshment supply'], descriptionEn: 'Donor registration, haemoglobin check and safe donation.' },
  { id: 'dental', type: 'DENTAL', title: 'Dental Camp', slotDurationMins: 20, totalCapacity: 100, physicalCapacity: 80, services: SERVICES_BY_TYPE.DENTAL, checklist: ['Confirm dentist availability', 'Arrange dental chair', 'Print registers', 'Sterilise instruments'], descriptionEn: 'Dental examination, scaling and oral hygiene guidance.' },
  { id: 'maternal', type: 'MATERNAL', title: 'Maternal & Child Health', slotDurationMins: 30, totalCapacity: 80, physicalCapacity: 60, services: SERVICES_BY_TYPE.MATERNAL, checklist: ['Confirm doctor availability', 'Arrange transport', 'Print registers', 'Prepare counselling leaflets'], descriptionEn: 'Maternal health screening and counselling.' },
];

const DEFAULT_ORG_SETTINGS = {
  organizationName: 'CHSC Community Health Initiative',
  logoUrl: null,
  contactEmail: 'contact@chsc.local',
  defaultSlotDuration: 30,
  bookingHoldMinutes: BOOKING_HOLD_MINUTES,
  requireCampApproval: false,
  supportedLanguages: ['en', 'kn'],
  emailProviderMode: 'SANDBOX',
  smsProviderMode: 'SANDBOX',
};

/**
 * Clicking a device alert returns to the hosted app, not the raw API host.
 * PUSH_APP_URL may include the GitHub Pages project subpath (`/CHCS`); without
 * it we fall back to the configured frontend origin and finally local dev.
 */
function pushTargetUrl(env = process.env) {
  const explicit = String(env.PUSH_APP_URL || env.PUSH_FRONTEND_URL || '').trim();
  const frontend = explicit || String(env.FRONTEND_ORIGIN || '')
    .split(',')
    .map((item) => item.trim())
    .find(Boolean);
  const base = String(frontend || `http://localhost:${PORT}`).replace(/\/+$/, '');
  if (base.endsWith('#/notifications')) return base;
  return `${base}/#/notifications`;
}

class ApiError extends Error {
  constructor(status, message, code = 'API_ERROR', details = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const pool = mysql.createPool(dbConnectionOptions());

const app = express();
// TRUST_PROXY is opt-in: false by default, 'loopback' / hop count / IP list when
// an explicit reverse proxy is deployed. Never trust X-Forwarded-* blindly.
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));
app.disable('x-powered-by');

const isDevRuntime = process.env.NODE_ENV !== 'production' && process.env.NODE_ENV !== 'test';
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', buildCsp({ isDev: isDevRuntime, allowedOrigins: ALLOWED_ORIGINS }));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Camera is required for the optional BarcodeDetector QR scanner on Camp Day.
  // Microphone and geolocation are never used by this application.
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  if (req.secure && !isDevRuntime) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

const corsOptions = {
  origin(origin, callback) {
    if (!origin || ALLOWED_ORIGINS.includes(origin) || ALLOWED_ORIGINS.includes('*')) {
      return callback(null, true);
    }
    // A denied origin is a client error. Previously this surfaced as a 500.
    return callback(new ApiError(403, 'CORS blocked origin.', 'CORS_FORBIDDEN'));
  },
  credentials: true,
};

app.use((req, res, next) => {
  req.id = String(req.headers['x-request-id'] || crypto.randomUUID());
  res.setHeader('X-Request-Id', req.id);
  next();
});

const corsMiddleware = cors(corsOptions);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  // Same-origin requests can still carry an Origin header (Vite marks module
  // scripts and stylesheets `crossorigin`). CORS only governs cross-origin
  // access, so never reject the service's own host.
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    try {
      if (new URL(origin).host === req.headers.host) {
        return cors({ credentials: true, origin: true })(req, res, next);
      }
    } catch {
      // Malformed Origin falls through to the allow-list check below.
    }
  }
  return corsMiddleware(req, res, next);
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

const limiters = createLimiters({
  disabled: String(process.env.RATE_LIMIT_DISABLED || 'false') === 'true',
});
const providers = createProviders(process.env, { quiet: process.env.NODE_ENV === 'test' });
app.use('/api', limiters.api);

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: ALLOWED_ORIGINS, credentials: true },
  transports: ['websocket', 'polling'],
  // Cap the decoded packet size. Incoming payload guards are applied per-event
  // below; outgoing payloads go through emitBounded().
  maxHttpBufferSize: 64 * 1024,
});

/** Socket auth state attached at handshake; never trusts client-supplied role. */
function anonymousSocketUser() {
  return { id: null, role: 'ANONYMOUS', name: null };
}

/* ---------------------------------------------------------------------------
 * Small utilities
 * ------------------------------------------------------------------------- */

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function parseTimeToMinutes(value) {
  if (value === null || value === undefined) return NaN;
  const text = String(value);
  const match = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return NaN;
  return Number(match[1]) * 60 + Number(match[2]);
}

function minutesToTime(totalMinutes) {
  const normalized = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(normalized / 60)).padStart(2, '0');
  const mm = String(normalized % 60).padStart(2, '0');
  return `${hh}:${mm}:00`;
}

function formatTime12(timeValue) {
  const minutes = parseTimeToMinutes(timeValue);
  if (!Number.isFinite(minutes)) return String(timeValue);
  let h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} ${suffix}`;
}

function todayIso() {
  const d = new Date();
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function maskName(name = '') {
  const parts = String(name).trim().split(/\s+/);
  return `${parts[0] || 'Guest'} ${parts[1] ? `${parts[1][0]}.` : ''}`.trim();
}

function maskEmail(email = '') {
  const [local, domain] = String(email).split('@');
  if (!domain) return 'hidden';
  return `${local.slice(0, 2)}***@${domain}`;
}

// 60 bits of cryptographic entropy in a human-typable base32 token. Legacy
// six-digit tokens remain valid for check-in, but every new pass is unguessable.
const QR_TOKEN_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeQrToken() {
  const bytes = crypto.randomBytes(12);
  let body = '';
  for (const byte of bytes) body += QR_TOKEN_ALPHABET[byte % QR_TOKEN_ALPHABET.length];
  return `CHSC-BLR-${body}`;
}

function makeTokenNumber() {
  const prefix = String.fromCharCode(65 + crypto.randomInt(0, 6));
  return `${prefix}-${crypto.randomInt(100000, 999999)}`;
}

function safeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    ageGroup: row.age_group,
    preferredLanguage: row.preferred_language,
    isActive: Boolean(row.is_active),
    lastLoginAt: row.last_login_at ? toIso(row.last_login_at) : null,
    createdAt: row.created_at,
  };
}

function publicCamp(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    descriptionEn: row.description_en,
    descriptionKn: row.description_kn,
    venue: row.venue,
    address: row.address,
    city: row.city,
    latitude: row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : null,
    longitude: row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : null,
    mapsUrl: buildMapsUrl(row),
    campDate: row.camp_date,
    startTime: row.start_time,
    endTime: row.end_time,
    slotDurationMins: Number(row.slot_duration_mins),
    totalCapacity: Number(row.total_capacity),
    physicalCapacity: Number(row.physical_capacity),
    status: row.status,
    campType: row.camp_type || 'GENERAL',
    serviceChecklist: servicesForCamp(row),
    avgServiceTimeMins: Number(row.avg_service_time_mins || 12),
    approvalStatus: row.approval_status || 'APPROVED',
    rejectionReason: row.rejection_reason || null,
    approvedBy: row.approved_by || null,
    approvedAt: row.approved_at || null,
    avgFeedbackRating: row.avg_feedback_rating === null || row.avg_feedback_rating === undefined
      ? null
      : Number(row.avg_feedback_rating),
    createdBy: row.created_by,
    creatorName: row.creator_name || null,
    slotCapacity: Number(row.slot_capacity || 0),
    bookedTotal: Number(row.booked_total || 0),
    waitingTotal: Number(row.waiting_total || 0),
    staffTotal: Number(row.staff_total || 0),
    createdAt: row.created_at,
  };
}

function publicSlot(row) {
  return {
    id: row.id,
    campId: row.camp_id,
    slotIndex: Number(row.slot_index),
    startTime: row.start_time,
    endTime: row.end_time,
    capacity: Number(row.capacity),
    bookedCount: Number(row.booked_count),
    waitingCount: Number(row.waiting_count || 0),
    remaining: Number(row.capacity) - Number(row.booked_count),
  };
}

/** Public-safe staff projection: never expose contact details (email/phone). */
function publicStaff(row) {
  return {
    id: row.id,
    campId: row.camp_id,
    userId: row.user_id,
    name: row.name,
    roleAtCamp: row.role_at_camp,
    shiftStart: row.shift_start,
    shiftEnd: row.shift_end,
    expectedLoadPerHour: Number(row.expected_load_per_hour),
    maxPatientsPerHour: Number(row.max_patients_per_hour),
    duties: row.duties,
    loadWarning: Number(row.expected_load_per_hour) > Number(row.max_patients_per_hour),
  };
}

function toIso(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function publicBooking(row) {
  if (!row) return null;
  const mapsUrl = buildMapsUrl(row);
  return {
    id: row.id,
    slotId: row.slot_id,
    campId: row.camp_id,
    patientId: row.patient_id,
    patientName: row.patient_name || undefined,
    qrToken: row.qr_token,
    tokenNumber: row.token_number,
    status: row.status,
    travelMode: row.travel_mode,
    pledgeOnTime: Boolean(row.pledge_on_time),
    familyMemberId: row.family_member_id || null,
    familyMemberName: row.family_member_name || null,
    source: row.source || 'ONLINE',
    feedback: row.feedback_rating !== undefined && row.feedback_rating !== null
      ? { rating: Number(row.feedback_rating), comment: row.feedback_comment || '', submittedAt: row.feedback_submitted_at }
      : null,
    prescreened: Boolean(row.prescreened),
    bookedAt: row.booked_at,
    holdExpiresAt: toIso(row.hold_expires_at),
    holdSeconds: row.booked_at && row.hold_expires_at
      ? Math.max(0, Math.round((new Date(row.hold_expires_at).getTime() - new Date(row.booked_at).getTime()) / 1000))
      : undefined,
    checkedInAt: row.checked_in_at,
    cancelledAt: row.cancelled_at,
    waitlistPosition: row.waitlist_position !== undefined ? Number(row.waitlist_position) : undefined,
    campTitle: row.camp_title || row.title || undefined,
    campDate: row.camp_date || undefined,
    venue: row.venue || undefined,
    address: row.address || undefined,
    city: row.city || undefined,
    latitude: row.latitude !== null && row.latitude !== undefined ? Number(row.latitude) : undefined,
    longitude: row.longitude !== null && row.longitude !== undefined ? Number(row.longitude) : undefined,
    mapsUrl: mapsUrl || undefined,
    // The exact string encoded in the ticket QR: Google Maps directions plus the
    // opaque ticket token in the fragment (ignored by Maps, read by our scanner).
    qrPayload: buildTicketQrPayload(mapsUrl, row.qr_token) || undefined,
    startTime: row.start_time || undefined,
    endTime: row.end_time || undefined,
  };
}

/** Everything a transactional message needs, with a real Maps navigation URL. */
function bookingMessageDetails({ booking, patient, camp, slot }) {
  const mapsUrl = buildMapsUrl(camp || {});
  return {
    patientName: patient?.name,
    bookingId: booking?.id,
    tokenNumber: booking?.token_number,
    qrToken: booking?.qr_token,
    campTitle: camp?.title,
    campDate: camp?.camp_date,
    startTime: slot?.start_time,
    endTime: slot?.end_time,
    venue: camp?.venue,
    address: camp?.address,
    city: camp?.city,
    mapsUrl,
    shortUrl: buildShortNavigationUrl(publicBaseUrl(process.env), booking?.qr_token),
  };
}

/** Attach real camp/slot context to a booking row before it is serialised. */
function withBookingContext(row, camp, slot) {
  if (!row) return row;
  return {
    ...row,
    camp_title: camp?.camp_title || camp?.title || row.camp_title || row.title,
    camp_date: camp?.camp_date || row.camp_date,
    venue: camp?.venue || row.venue,
    address: camp?.address || row.address,
    city: camp?.city || row.city,
    latitude: camp?.latitude ?? row.latitude,
    longitude: camp?.longitude ?? row.longitude,
    start_time: slot?.start_time || row.start_time,
    end_time: slot?.end_time || row.end_time,
  };
}

/** Only the minimum promoted-patient identity is safe for a REST response. */
function publicPromotedPatient(patient) {
  if (!patient) return null;
  return { id: patient.id, name: patient.name };
}

function publicNotification(row) {
  return {
    id: row.id,
    bookingId: row.booking_id,
    userId: row.user_id,
    channel: row.channel,
    type: row.type,
    recipient: row.recipient,
    subject: row.subject,
    message: row.message,
    provider: row.provider,
    status: row.status,
    attempts: Number(row.attempts || 0),
    lastError: row.last_error || null,
    providerMessageId: row.provider_message_id || null,
    simulated: String(row.status || '').toUpperCase() === 'SIMULATED',
    sentAt: row.sent_at,
    updatedAt: row.updated_at || row.sent_at,
  };
}

/**
 * Read a MySQL JSON column defensively.
 * mysql2 returns JSON columns already decoded; some driver/pool configs return
 * the raw string. Handle both so a page can never 500 on valid data.
 */
function decodeJsonColumn(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return { raw: String(value) };
  }
}

/* ---------------------------------------------------------------------------
 * Extended workflow projections and shared helpers
 * ------------------------------------------------------------------------- */

async function loadOrgSettings(conn = pool) {
  const [rows] = await conn.query('SELECT * FROM org_settings WHERE id = 1');
  const row = rows[0];
  return {
    ...DEFAULT_ORG_SETTINGS,
    ...(row || {}),
    organizationName: row?.organization_name || DEFAULT_ORG_SETTINGS.organizationName,
    contactEmail: row?.contact_email || DEFAULT_ORG_SETTINGS.contactEmail,
    supportedLanguages: decodeJsonColumn(row?.supported_languages) || DEFAULT_ORG_SETTINGS.supportedLanguages,
    requireCampApproval: Boolean(row?.require_camp_approval),
    defaultSlotDuration: Number(row?.default_slot_duration || DEFAULT_ORG_SETTINGS.defaultSlotDuration),
    bookingHoldMinutes: Number(row?.booking_hold_minutes || DEFAULT_ORG_SETTINGS.bookingHoldMinutes),
    emailProviderMode: row?.email_provider_mode || DEFAULT_ORG_SETTINGS.emailProviderMode,
    smsProviderMode: row?.sms_provider_mode || DEFAULT_ORG_SETTINGS.smsProviderMode,
    logoUrl: row?.logo_url || null,
    updatedAt: row?.updated_at || null,
  };
}

function publicOrgSettings(s) {
  return {
    organizationName: s.organizationName,
    logoUrl: s.logoUrl,
    contactEmail: s.contactEmail,
    defaultSlotDuration: s.defaultSlotDuration,
    bookingHoldMinutes: s.bookingHoldMinutes,
    requireCampApproval: s.requireCampApproval,
    supportedLanguages: s.supportedLanguages,
    emailProviderMode: s.emailProviderMode,
    smsProviderMode: s.smsProviderMode,
    // Masked by design: keys live in environment variables, never in the API.
    emailApiKeyConfigured: Boolean(
      process.env.BREVO_API_KEY || process.env.MAIL_PASS || process.env.SMTP_PASS,
    ),
    smsApiKeyConfigured: Boolean(
      process.env.FAST2SMS_API_KEY || process.env.SMS_API_KEY || process.env.FAST2SMS_KEY,
    ),
    updatedAt: s.updatedAt,
    provenance: 'live-mysql',
  };
}

function publicFamilyMember(row) {
  if (!row) return null;
  return {
    id: row.id,
    patientId: row.patient_id,
    name: row.name,
    age: row.age === null || row.age === undefined ? null : Number(row.age),
    relationship: row.relationship,
    createdAt: row.created_at,
  };
}

function publicChecklistItem(row) {
  return {
    id: row.id,
    campId: row.camp_id,
    item: row.item,
    isDone: Boolean(row.is_done),
    doneBy: row.done_by,
    doneByName: row.done_by_name || null,
    doneAt: row.done_at,
  };
}

function publicInApp(row) {
  return {
    id: row.id,
    userId: row.user_id,
    type: row.type,
    message: row.message,
    isRead: Boolean(row.is_read),
    createdAt: row.created_at,
  };
}

function servicesForCamp(camp) {
  const explicit = decodeJsonColumn(camp?.service_checklist || camp?.serviceChecklist);
  if (Array.isArray(explicit) && explicit.length) return explicit.map(String);
  return SERVICES_BY_TYPE[camp?.camp_type || camp?.campType || 'GENERAL'] || SERVICES_BY_TYPE.GENERAL;
}

/**
 * In-app inbox rows are the source of truth. Socket.io only tells the browser
 * that a row exists; the client re-fetches the real MySQL-backed list.
 */
async function insertInAppNotification(conn, { userId, type, message }) {
  if (!userId) return null;
  const [result] = await conn.query(
    'INSERT INTO in_app_notifications (user_id, type, message) VALUES (?, ?, ?)',
    [userId, String(type).slice(0, 50), String(message).slice(0, 1000)],
  );
  const rows = await conn.query('SELECT * FROM in_app_notifications WHERE id = ?', [result.insertId]);
  const row = rows[0][0];
  const safe = publicInApp(row);
  emitBounded(io.to(`user:${userId}`), 'notification:new', {
    ...safe,
    recipient: `user:${userId}`,
    channel: 'IN_APP',
  });
  emitBounded(io.to(`user:${userId}`), 'inapp:changed', { userId: Number(userId), id: safe.id });
  return safe;
}

/**
 * Extended staff queue: check-in order, per-patient queue number, derived
 * service list, status and a simple position × average-service-time estimate.
 */
async function getServiceQueueSnapshot(campId) {
  const id = Number(campId);
  const [campRows] = await pool.query(
    'SELECT id, title, camp_type, service_checklist, avg_service_time_mins FROM camps WHERE id = ?',
    [id],
  );
  if (!campRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
  const camp = campRows[0];
  const services = servicesForCamp(camp);
  const avgMinutes = Math.max(1, Number(camp.avg_service_time_mins) || 12);

  const [rows] = await pool.query(
    `SELECT b.id, b.token_number, b.status, b.checked_in_at, b.family_member_id, b.source,
            u.name AS patient_name, fm.name AS family_name, s.start_time, s.end_time
       FROM bookings b
       JOIN users u ON u.id = b.patient_id
       JOIN slots s ON s.id = b.slot_id
       LEFT JOIN family_members fm ON fm.id = b.family_member_id
      WHERE b.camp_id = ? AND b.status IN ('CHECKED_IN','COMPLETED','NO_SHOW')
      ORDER BY b.checked_in_at ASC, b.id ASC`,
    [id],
  );

  const [recordRows] = await pool.query(
    `SELECT sr.booking_id, sr.service_name, sr.outcome
       FROM service_records sr JOIN bookings b ON b.id = sr.booking_id
      WHERE b.camp_id = ? ORDER BY sr.id ASC`,
    [id],
  );
  const [noteRows] = await pool.query(
    `SELECT vn.booking_id, vn.note FROM visit_notes vn
       JOIN bookings b ON b.id = vn.booking_id WHERE b.camp_id = ? ORDER BY vn.id ASC`,
    [id],
  );
  const byBooking = (rowsList, key) => {
    const map = new Map();
    for (const row of rowsList) {
      if (!map.has(row.booking_id)) map.set(row.booking_id, []);
      map.get(row.booking_id).push(row[key]);
    }
    return map;
  };
  const records = byBooking(recordRows, 'service_name');
  const notes = byBooking(noteRows, 'note');

  let position = 0;
  const patients = rows.map((row) => {
    const active = row.status === 'CHECKED_IN';
    if (active) position += 1;
    const completedServices = records.get(row.id) || [];
    return {
      id: row.id,
      tokenNumber: row.token_number,
      patientName: row.family_name || maskName(row.patient_name),
      accountHolder: row.family_name ? maskName(row.patient_name) : undefined,
      familyMemberId: row.family_member_id,
      source: row.source,
      slot: `${formatTime12(row.start_time)} – ${formatTime12(row.end_time)}`,
      startTime: row.start_time,
      checkedInAt: row.checked_in_at,
      queueNumber: active ? position : null,
      status: row.status === 'COMPLETED' ? 'DONE' : row.status === 'NO_SHOW' ? 'NO_SHOW' : 'WAITING',
      services: services.map((name) => ({
        name,
        completed: completedServices.includes(name),
      })),
      estimatedWaitMinutes: active ? (position - 1) * avgMinutes : 0,
      notes: notes.get(row.id) || [],
    };
  });

  return {
    campId: id,
    campTitle: camp.title,
    services,
    avgServiceTimeMinutes: avgMinutes,
    patients,
    waiting: patients.filter((p) => p.status === 'WAITING').length,
    done: patients.filter((p) => p.status === 'DONE').length,
    updatedAt: new Date().toISOString(),
    provenance: 'live-mysql',
  };
}

async function auditLog({ actorId, actorName, action, targetType, targetId, before, after }) {
  try {
    await pool.query(
      `INSERT INTO audit_log (actor_id, actor_name, action, target_type, target_id, \`before\`, \`after\`)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [actorId, actorName, action, targetType, targetId, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null],
    );
  } catch (e) {
    // Audit must never break the primary request.
    console.error('[audit] failed:', e.message);
  }
}

async function withTransaction(work) {
  const conn = await pool.getConnection();
  try {
    // READ COMMITTED minimises gap-lock surprises while SELECT ... FOR UPDATE
    // still provides an exclusive X-lock on the targeted slot index record.
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (error) {
    try {
      await conn.rollback();
    } catch (_) {
      /* connection may already be closed */
    }
    throw error;
  } finally {
    conn.release();
  }
}

/* ---------------------------------------------------------------------------
 * Seat holds, confirmation and expiry
 *
 * A successful booking reserves inventory but is deliberately HELD for a short,
 * bounded window. Confirmation is a second, atomic mutation under the same slot
 * row lock. Expiry releases inventory and hands the seat to the next FIFO
 * waiter, so an abandoned checkout can never leak capacity.
 * ------------------------------------------------------------------------- */

function auditEvent(action, targetType, targetId, before, after) {
  return { action, targetType, targetId, before, after };
}

async function writeAuditEvents(events = [], actor = null) {
  for (const event of events) {
    await auditLog({
      actorId: actor?.id || null,
      actorName: actor?.name || 'system',
      ...event,
    });
  }
}

async function fetchBookingRow(conn, bookingId) {
  const [rows] = await conn.query('SELECT * FROM bookings WHERE id = ? FOR UPDATE', [bookingId]);
  return rows[0] || null;
}

async function fetchPatientRow(conn, patientId) {
  const [rows] = await conn.query(
    'SELECT id, name, phone, email FROM users WHERE id = ? AND is_active = 1',
    [patientId],
  );
  return rows[0] || null;
}

/** Create (or reuse a cancelled/expired row for) a timed seat reservation. */
async function createHoldBooking(
  conn,
  { slot, camp, patient, travelMode = null, pledge = false, minutes = BOOKING_HOLD_MINUTES, existing = null, familyMemberId = null },
) {
  const qrToken = makeQrToken();
  const tokenNumber = makeTokenNumber();
  let bookingId;
  if (existing?.id) {
    await conn.query(
      `UPDATE bookings
       SET status = 'HELD', qr_token = ?, token_number = ?, travel_mode = ?, pledge_on_time = ?,
           family_member_id = ?, source = 'ONLINE',
           hold_expires_at = DATE_ADD(NOW(), INTERVAL ? MINUTE),
           booked_at = NOW(), checked_in_at = NULL, cancelled_at = NULL
       WHERE id = ?`,
      [qrToken, tokenNumber, travelMode, pledge ? 1 : 0, familyMemberId, minutes, existing.id],
    );
    bookingId = existing.id;
  } else {
    const [insert] = await conn.query(
      `INSERT INTO bookings
         (slot_id, camp_id, patient_id, qr_token, token_number, status,
          travel_mode, pledge_on_time, family_member_id, source, hold_expires_at)
       VALUES (?, ?, ?, ?, ?, 'HELD', ?, ?, ?, 'ONLINE', DATE_ADD(NOW(), INTERVAL ? MINUTE))`,
      [
        slot.id,
        camp.id || camp.camp_id,
        patient.id,
        qrToken,
        tokenNumber,
        travelMode,
        pledge ? 1 : 0,
        familyMemberId,
        minutes,
      ],
    );
    bookingId = insert.insertId;
  }
  return fetchBookingRow(conn, bookingId);
}

async function confirmHeldBooking(conn, booking, { slot, camp, patient }) {
  const before = { status: booking.status, holdExpiresAt: toIso(booking.hold_expires_at) };
  await conn.query(
    `UPDATE bookings
     SET status = 'CONFIRMED', hold_expires_at = NULL, cancelled_at = NULL
     WHERE id = ? AND status = 'HELD'`,
    [booking.id],
  );
  await conn.query(
    `UPDATE waitlist
     SET status = 'CANCELLED', promotion_expires_at = NULL
     WHERE slot_id = ? AND patient_id = ? AND status = 'PROMOTED'`,
    [booking.slot_id, booking.patient_id],
  );
  await remindersEngine.scheduleForBooking(conn, {
    bookingId: booking.id,
    campDate: camp.camp_date,
    startTime: slot.start_time,
  });

  const details = bookingMessageDetails({
    booking,
    patient,
    camp,
    slot,
  });
  const built = buildMessages('BOOKING_CONFIRMED', details);
  const payload = { ...details, slotId: slot.id, eventKey: 'confirmed' };
  const notifications = [
    await insertNotification(conn, {
      bookingId: booking.id,
      userId: patient.id,
      channel: 'SMS',
      type: 'BOOKING_CONFIRMED',
      recipient: patient.phone,
      message: built.sms,
      provider: providerFor('SMS'),
      status: 'PENDING',
      eventKey: 'confirmed',
      payload,
    }),
    ...(await emailNotifications(conn, {
      bookingId: booking.id,
      userId: patient.id,
      channel: 'EMAIL',
      type: 'BOOKING_CONFIRMED',
      recipient: patient.email,
      subject: built.subject,
      message: built.text,
      provider: providerFor('EMAIL'),
      status: 'PENDING',
      eventKey: 'confirmed',
      payload,
    })),
  ];

  return {
    booking: { ...booking, status: 'CONFIRMED', hold_expires_at: null },
    notifications,
    audit: auditEvent(
      'CONFIRM_HOLD',
      'booking',
      booking.id,
      before,
      { status: 'CONFIRMED', confirmedAt: new Date().toISOString() },
    ),
  };
}

/** Atomically give a released seat to the next eligible FIFO waiter as a HELD claim. */
async function promoteNextWaiter(conn, { slotId, campId, source = 'release' }) {
  const [slotRows] = await conn.query(
    `SELECT s.*, c.title, c.venue, c.address, c.city, c.latitude, c.longitude,
            c.camp_date, c.status AS camp_status
     FROM slots s JOIN camps c ON c.id = s.camp_id
     WHERE s.id = ? FOR UPDATE`,
    [slotId],
  );
  if (!slotRows.length) return null;
  const slot = slotRows[0];
  if (slot.camp_status !== 'PUBLISHED') return null;
  if (Number(slot.booked_count) >= Number(slot.capacity)) return null;

  const [waiters] = await conn.query(
    `SELECT w.*, p.name, p.phone, p.email
     FROM waitlist w JOIN users p ON p.id = w.patient_id
     WHERE w.slot_id = ? AND w.camp_id = ? AND w.status = 'WAITING'
       AND NOT EXISTS (
         SELECT 1 FROM bookings b2
         WHERE b2.patient_id = w.patient_id AND b2.camp_id = w.camp_id
           AND b2.status IN (${ACTIVE_BOOKING_STATUSES.map(() => '?').join(',')})
       )
     ORDER BY w.created_at ASC, w.id ASC
     LIMIT 1 FOR UPDATE`,
    [slotId, campId, ...ACTIVE_BOOKING_STATUSES],
  );
  if (!waiters.length) return null;
  const waiter = waiters[0];

  const [existing] = await conn.query(
    'SELECT * FROM bookings WHERE slot_id = ? AND patient_id = ? FOR UPDATE',
    [slotId, waiter.patient_id],
  );
  const booking = await createHoldBooking(conn, {
    slot,
    camp: { id: campId, title: slot.title, camp_date: slot.camp_date },
    patient: { id: waiter.patient_id, name: waiter.name, phone: waiter.phone, email: waiter.email },
    minutes: PROMOTION_HOLD_MINUTES,
    existing: existing[0] || null,
  });

  const [seatUpdate] = await conn.query(
    `UPDATE slots SET booked_count = booked_count + 1
     WHERE id = ? AND booked_count < capacity`,
    [slotId],
  );
  if (seatUpdate.affectedRows !== 1) {
    throw new ApiError(409, 'Seat changed unexpectedly. Please retry.', 'SEAT_RACE_RETRY');
  }

  await conn.query(
    `UPDATE waitlist SET status = 'PROMOTED', promoted_at = NOW(),
       promotion_expires_at = ? WHERE id = ?`,
    [booking.hold_expires_at, waiter.id],
  );

  const details = bookingMessageDetails({
    booking,
    patient: { name: waiter.name },
    camp: slot,
    slot,
  });
  const built = buildMessages('WAITLIST_PROMOTED', details);
  const payload = {
    ...details,
    fromWaitlistId: waiter.id,
    slotId,
    holdExpiresAt: toIso(booking.hold_expires_at),
    eventKey: `promotion-${waiter.id}`,
  };
  const notifications = [
    await insertNotification(conn, {
      bookingId: booking.id,
      userId: waiter.patient_id,
      channel: 'SMS',
      type: 'WAITLIST_PROMOTED',
      recipient: waiter.phone,
      message: built.sms,
      provider: providerFor('SMS'),
      status: 'PENDING',
      eventKey: `promotion-${waiter.id}`,
      payload,
    }),
    ...(await emailNotifications(conn, {
      bookingId: booking.id,
      userId: waiter.patient_id,
      channel: 'EMAIL',
      type: 'WAITLIST_PROMOTED',
      recipient: waiter.email,
      subject: built.subject,
      message: built.text,
      provider: providerFor('EMAIL'),
      status: 'PENDING',
      eventKey: `promotion-${waiter.id}`,
      payload,
    })),
  ];

  return {
    booking,
    patient: { id: waiter.patient_id, name: waiter.name, phone: waiter.phone, email: waiter.email },
    waitlistId: waiter.id,
    notifications,
    source,
    audit: auditEvent(
      'PROMOTE_WAITLIST',
      'booking',
      booking.id,
      { waitlistStatus: 'WAITING' },
      { status: 'HELD', waitlistStatus: 'PROMOTED', source },
    ),
  };
}

/** Release a reserved seat. Used by patient cancellation and both expiry sweeps. */
async function releaseReservedSeat(
  conn,
  booking,
  { finalStatus = 'EXPIRED', reason = 'hold_expired' } = {},
) {
  const [slotRows] = await conn.query(
    `SELECT s.*, c.title, c.venue, c.address, c.city, c.latitude, c.longitude,
            c.camp_date, c.status AS camp_status
     FROM slots s JOIN camps c ON c.id = s.camp_id
     WHERE s.id = ? FOR UPDATE`,
    [booking.slot_id],
  );
  if (!slotRows.length) throw new ApiError(404, 'Slot not found.', 'SLOT_NOT_FOUND');
  const slot = slotRows[0];
  const patient = await fetchPatientRow(conn, booking.patient_id);

  const [released] = await conn.query(
    `UPDATE bookings SET status = ?, cancelled_at = NOW()
     WHERE id = ? AND status = 'HELD'`,
    [finalStatus, booking.id],
  );
  if (released.affectedRows !== 1) {
    throw new ApiError(409, 'This reservation is no longer active.', 'NOT_HELD', {
      status: booking.status,
    });
  }
  await remindersEngine.cancelForBooking(conn, booking.id);
  await decrementBookedCount(conn, booking.slot_id);
  await conn.query(
    `UPDATE waitlist SET status = 'EXPIRED', promotion_expires_at = NULL
     WHERE slot_id = ? AND patient_id = ? AND status = 'PROMOTED'`,
    [booking.slot_id, booking.patient_id],
  );

  const notifications = [];
  if (patient) {
    const details = bookingMessageDetails({
      booking,
      patient,
      camp: slot,
      slot,
    });
    const built = buildMessages('CANCELLATION', details);
    const payload = { ...details, reason, eventKey: `release-${finalStatus}` };
    notifications.push(
      await insertNotification(conn, {
        bookingId: booking.id,
        userId: patient.id,
        channel: 'SMS',
        type: 'CANCELLATION',
        recipient: patient.phone,
        message: built.sms,
        provider: providerFor('SMS'),
        status: 'PENDING',
        eventKey: `release-${finalStatus}`,
        payload,
      }),
      ...(await emailNotifications(conn, {
        bookingId: booking.id,
        userId: patient.id,
        channel: 'EMAIL',
        type: 'CANCELLATION',
        recipient: patient.email,
        subject: built.subject,
        message: built.text,
        provider: providerFor('EMAIL'),
        status: 'PENDING',
        eventKey: `release-${finalStatus}`,
        payload,
      })),
    );
  }

  const promoted = await promoteNextWaiter(conn, {
    slotId: booking.slot_id,
    campId: booking.camp_id,
    source: reason,
  });
  if (promoted) notifications.push(...promoted.notifications);

  return {
    releasedBooking: { ...booking, status: finalStatus, cancelled_at: new Date() },
    promoted,
    notifications,
    slotId: booking.slot_id,
    campId: booking.camp_id,
    audits: [
      auditEvent(
        finalStatus === 'CANCELLED' ? 'CANCEL_BOOKING' : 'EXPIRE_HOLD',
        'booking',
        booking.id,
        { status: 'HELD', holdExpiresAt: toIso(booking.hold_expires_at) },
        { status: finalStatus, reason },
      ),
      ...(promoted ? [promoted.audit] : []),
    ],
  };
}

async function runHoldExpirySweep(trigger = 'cron') {
  const summary = await withTransaction(async (conn) => {
    const result = {
      expiredHolds: 0,
      expiredPromotions: 0,
      promotedWaiters: 0,
      notifications: [],
      audits: [],
      slotIds: new Set(),
    };

    const [expiredHolds] = await conn.query(
      `SELECT id FROM bookings
       WHERE status = 'HELD' AND hold_expires_at <= NOW()
       ORDER BY hold_expires_at ASC, id ASC
       LIMIT ? FOR UPDATE SKIP LOCKED`,
      [HOLD_EXPIRY_BATCH_SIZE],
    );
    for (const row of expiredHolds) {
      const booking = await fetchBookingRow(conn, row.id);
      if (!booking || booking.status !== 'HELD') continue;
      const outcome = await releaseReservedSeat(conn, booking, {
        finalStatus: 'EXPIRED',
        reason: 'hold_expired',
      });
      result.expiredHolds += 1;
      result.slotIds.add(outcome.slotId);
      result.notifications.push(...outcome.notifications);
      result.audits.push(...outcome.audits);
      if (outcome.promoted) result.promotedWaiters += 1;
    }

    const [expiredPromotions] = await conn.query(
      `SELECT id FROM waitlist
       WHERE status = 'PROMOTED' AND promotion_expires_at <= NOW()
       ORDER BY promotion_expires_at ASC, id ASC
       LIMIT ? FOR UPDATE SKIP LOCKED`,
      [HOLD_EXPIRY_BATCH_SIZE],
    );
    for (const row of expiredPromotions) {
      const [rows] = await conn.query(
        'SELECT * FROM waitlist WHERE id = ? AND status = \'PROMOTED\' FOR UPDATE',
        [row.id],
      );
      const waitlist = rows[0];
      if (!waitlist) continue;
      const [bookingRows] = await conn.query(
        `SELECT * FROM bookings
         WHERE slot_id = ? AND patient_id = ? AND status = 'HELD'
         LIMIT 1 FOR UPDATE`,
        [waitlist.slot_id, waitlist.patient_id],
      );
      if (bookingRows.length) {
        const outcome = await releaseReservedSeat(conn, bookingRows[0], {
          finalStatus: 'EXPIRED',
          reason: 'promotion_expired',
        });
        result.expiredPromotions += 1;
        result.slotIds.add(outcome.slotId);
        result.notifications.push(...outcome.notifications);
        result.audits.push(...outcome.audits);
        if (outcome.promoted) result.promotedWaiters += 1;
      } else {
        await conn.query(
          `UPDATE waitlist SET status = 'EXPIRED', promotion_expires_at = NULL WHERE id = ?`,
          [waitlist.id],
        );
        result.expiredPromotions += 1;
        result.audits.push(
          auditEvent('EXPIRE_PROMOTION', 'waitlist', waitlist.id, { status: 'PROMOTED' }, { status: 'EXPIRED' }),
        );
      }
    }

    return { ...result, slotIds: [...result.slotIds] };
  });

  await writeAuditEvents(summary.audits, { id: null, name: 'system' });
  publishNotifications(summary.notifications);
  emitBounded(io, 'holds:expired', { trigger, ...summary });
  return {
    trigger,
    expiredHolds: summary.expiredHolds,
    expiredPromotions: summary.expiredPromotions,
    promotedWaiters: summary.promotedWaiters,
    slotIds: summary.slotIds,
  };
}

/* ---------------------------------------------------------------------------
 * Authentication & role middleware
 * ------------------------------------------------------------------------- */

function signToken(user) {
  return jwt.sign(
    {
      sub: String(user.id),
      role: user.role,
      name: user.name,
      email: user.email,
      // Session generation: a password change bumps users.token_version and
      // every older token therefore fails verification below.
      tv: Number(user.token_version || 0),
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES, issuer: 'chsc-cmrit' },
  );
}

/**
 * Resolve the *current* user from the database. JWT claims for role/name are
 * snapshots and must never be trusted after a role change, deactivation or
 * rename: only `sub` is authoritative. Helper-generated tokens only need a
 * valid `sub` — the DB supplies role/name/email.
 */
async function userFromToken(token) {
  const payload = jwt.verify(token, JWT_SECRET, { issuer: 'chsc-cmrit' });
  const id = Number(payload.sub);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(401, 'Session expired or token invalid.', 'AUTH_INVALID');
  }
  const [rows] = await pool.query(
    'SELECT id, name, email, role, is_active, token_version FROM users WHERE id = ?',
    [id],
  );
  if (!rows.length || !rows[0].is_active) {
    throw new ApiError(401, 'User no longer active.', 'USER_INACTIVE');
  }
  // A token issued before the last password change carries an older version
  // number and must be rejected, not silently accepted.
  if (Number(payload.tv || 0) !== Number(rows[0].token_version || 0)) {
    throw new ApiError(401, 'Session expired or token invalid.', 'AUTH_INVALID');
  }
  return {
    id: rows[0].id,
    role: rows[0].role,
    name: rows[0].name,
    email: rows[0].email,
  };
}

function bearerToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

const authenticate = asyncHandler(async (req, _res, next) => {
  const token = bearerToken(req);
  if (!token) return next(new ApiError(401, 'Authentication token required.', 'AUTH_REQUIRED'));
  try {
    req.user = await userFromToken(token);
    return next();
  } catch (error) {
    if (error instanceof ApiError || error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
      return next(new ApiError(401, 'Session expired or token invalid.', 'AUTH_INVALID'));
    }
    return next(error);
  }
});

async function optionalAuth(req, _res, next) {
  const token = bearerToken(req);
  if (token) {
    try {
      req.user = await userFromToken(token);
    } catch (_) {
      req.user = null;
    }
  }
  next();
}

function requireRole(...roles) {
  const allowed = roles.map((r) => r.toUpperCase());
  return (req, _res, next) => {
    if (!req.user) return next(new ApiError(401, 'Authentication required.', 'AUTH_REQUIRED'));
    if (!allowed.includes(req.user.role)) {
      return next(
        new ApiError(403, `Role ${req.user.role} cannot perform this action.`, 'ROLE_FORBIDDEN', {
          allowed,
        }),
      );
    }
    return next();
  };
}

/* ---------------------------------------------------------------------------
 * Transactional gateway (SMTP + Fast2SMS, sandbox when unconfigured)
 * ------------------------------------------------------------------------- */

function providerMeta(channel) {
  const provider =
    channel === 'SMS' ? providers.sms : channel === 'PUSH' ? providers.push : providers.email;
  return {
    name: provider.name,
    live: Boolean(provider.live),
    // notifications_log.status ENUM starts live attempts at QUEUED, not PENDING.
    status: provider.live ? 'QUEUED' : 'SIMULATED',
    simulated: !provider.live,
  };
}

function providerFor(channel) {
  return providerMeta(channel).name;
}

const MAX_DELIVERY_ATTEMPTS = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Stable idempotency key: one event, one channel, one booking/user. */
function notificationDedupeKey(data) {
  if (data.dedupeKey) return String(data.dedupeKey).slice(0, 190);
  const event = data.eventKey || 'primary';
  const owner = data.bookingId ? `b${data.bookingId}` : `u${data.userId || 0}`;
  return `${owner}:${data.type}:${data.channel}:${event}`.slice(0, 190);
}

async function insertNotification(conn, data) {
  const payload = data.payload ? JSON.stringify(data.payload) : null;
  const meta = providerMeta(data.channel);
  // A configured real provider starts PENDING and is updated to SENT/FAILED by
  // the delivery attempt. With no credentials it stays honestly SIMULATED.
  const status = meta.live ? 'QUEUED' : 'SIMULATED';
  const dedupeKey = notificationDedupeKey(data);
  const [result] = await conn.query(
    `INSERT INTO notifications_log
       (booking_id, user_id, channel, type, recipient, subject, message, provider, status,
        dedupe_key, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
    [
      data.bookingId || null,
      data.userId || null,
      data.channel,
      data.type,
      data.recipient,
      data.subject || null,
      data.message,
      data.provider || meta.name,
      status,
      dedupeKey,
      payload,
    ],
  );
  const duplicate = Number(result.affectedRows) !== 1;
  return {
    id: result.insertId,
    bookingId: data.bookingId || null,
    userId: data.userId || null,
    channel: data.channel,
    type: data.type,
    recipient: data.recipient,
    subject: data.subject || null,
    message: data.message,
    provider: data.provider || meta.name,
    status,
    attempts: 0,
    lastError: null,
    providerMessageId: null,
    dedupeKey,
    payload: data.payload || null,
    duplicate,
    sentAt: new Date().toISOString(),
    simulated: meta.simulated,
  };
}

/**
 * EMAIL rows require a real recipient. Phone-only walk-ins are legitimate
 * users with no email address, so skip the channel instead of inserting an
 * empty/fabricated address. Returns an array so callers can spread it into a
 * notification list without leaving null entries behind.
 */
async function emailNotifications(conn, data) {
  if (!data.recipient || !String(data.recipient).trim()) return [];
  return [await insertNotification(conn, data)];
}

/**
 * A new account is confirmed on both channels the patient supplied at
 * registration: an SMS to that exact phone number and an email to that exact
 * address. Rows are written before the response so the audit trail is never
 * lost, while delivery itself runs after the response — a gateway outage is
 * recorded honestly as FAILED and can never fail the signup.
 */
async function registrationNotifications(conn, user) {
  const payload = { patientName: user.name, siteUrl: publicBaseUrl(process.env) };
  const built = buildMessages('ACCOUNT_CREATED', payload);

  const notifications = [
    await insertNotification(conn, {
      userId: user.id,
      channel: 'SMS',
      type: 'ACCOUNT_CREATED',
      recipient: user.phone,
      message: built.sms,
      provider: providerFor('SMS'),
      eventKey: 'registered',
      payload,
    }),
  ];

  notifications.push(
    ...(await emailNotifications(conn, {
      userId: user.id,
      channel: 'EMAIL',
      type: 'ACCOUNT_CREATED',
      recipient: user.email,
      subject: built.subject,
      message: built.text,
      provider: providerFor('EMAIL'),
      eventKey: 'registered',
      payload,
    })),
  );

  return notifications;
}

/**
 * Confirmation for a self-service contact change. Only the channels that
 * actually changed are written, so a name edit never sends a message and a
 * phone change is proven on the new number immediately.
 */
async function contactUpdateNotifications(conn, user, changedFields = []) {
  const payload = { patientName: user.name, siteUrl: publicBaseUrl(process.env) };
  const built = buildMessages('CONTACT_UPDATED', payload);
  const eventKey = `contact-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const notifications = [];

  if (changedFields.includes('phone')) {
    notifications.push(
      await insertNotification(conn, {
        userId: user.id,
        channel: 'SMS',
        type: 'CONTACT_UPDATED',
        recipient: user.phone,
        message: built.sms,
        provider: providerFor('SMS'),
        eventKey,
        payload,
      }),
    );
  }

  if (changedFields.includes('email')) {
    notifications.push(
      ...(await emailNotifications(conn, {
        userId: user.id,
        channel: 'EMAIL',
        type: 'CONTACT_UPDATED',
        recipient: user.email,
        subject: built.subject,
        message: built.text,
        provider: providerFor('EMAIL'),
        eventKey,
        payload,
      })),
    );
  }

  return notifications;
}

/** Security alert after a password change — email only, never an SMS cost. */
async function passwordChangedNotifications(conn, user) {
  const payload = { patientName: user.name, siteUrl: publicBaseUrl(process.env) };
  const built = buildMessages('PASSWORD_CHANGED', payload);
  return emailNotifications(conn, {
    userId: user.id,
    channel: 'EMAIL',
    type: 'PASSWORD_CHANGED',
    recipient: user.email,
    subject: built.subject,
    message: built.text,
    provider: providerFor('EMAIL'),
    eventKey: `password-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    payload,
  });
}

async function updateNotificationStatus(id, status, extra = {}) {
  try {
    const columns = ['status = ?'];
    const params = [status];
    if (extra.attempts !== undefined) {
      columns.push('attempts = ?');
      params.push(extra.attempts);
    }
    if (extra.lastError !== undefined) {
      columns.push('last_error = ?');
      params.push(extra.lastError ? String(extra.lastError).slice(0, 500) : null);
    }
    if (extra.providerMessageId !== undefined) {
      columns.push('provider_message_id = ?');
      params.push(extra.providerMessageId ? String(extra.providerMessageId).slice(0, 190) : null);
    }
    params.push(id);
    await pool.query(`UPDATE notifications_log SET ${columns.join(', ')} WHERE id = ?`, params);
  } catch (error) {
    console.warn('[notification status update]', error.message);
  }
}

/**
 * Rebuild the full logistics payload for a notification. New rows carry it in
 * `payload`; legacy rows are hydrated from the booking so an admin retry still
 * produces a complete, navigable message.
 */
async function hydrateNotificationDetails(row) {
  const payload = decodeJsonColumn(row.payload) || {};
  const details = {
    patientName: payload.patientName,
    bookingId: row.booking_id,
    tokenNumber: payload.tokenNumber,
    qrToken: payload.qrToken,
    campTitle: payload.campTitle,
    campDate: payload.campDate,
    startTime: payload.startTime,
    endTime: payload.endTime,
    venue: payload.venue,
    address: payload.address,
    city: payload.city,
    mapsUrl: payload.mapsUrl,
    shortUrl: payload.shortUrl,
    siteUrl: payload.siteUrl || publicBaseUrl(process.env),
    waitlistPosition: payload.waitlistPosition,
  };

  if (row.booking_id && (!details.campTitle || !details.mapsUrl || !details.qrToken)) {
    const [rows] = await pool.query(
      `SELECT b.id, b.token_number, b.qr_token, p.name AS patient_name,
              c.title, c.camp_date, c.venue, c.address, c.city, c.latitude, c.longitude,
              s.start_time, s.end_time
       FROM bookings b
       JOIN camps c ON c.id = b.camp_id
       JOIN slots s ON s.id = b.slot_id
       JOIN users p ON p.id = b.patient_id
       WHERE b.id = ?`,
      [row.booking_id],
    );
    if (rows.length) {
      const booking = rows[0];
      details.patientName = details.patientName || booking.patient_name;
      details.tokenNumber = details.tokenNumber || booking.token_number;
      details.qrToken = details.qrToken || booking.qr_token;
      details.campTitle = details.campTitle || booking.title;
      details.campDate = details.campDate || booking.camp_date;
      details.startTime = details.startTime || booking.start_time;
      details.endTime = details.endTime || booking.end_time;
      details.venue = details.venue || booking.venue;
      details.address = details.address || booking.address;
      details.city = details.city || booking.city;
      details.mapsUrl = details.mapsUrl || buildMapsUrl(booking);
      details.shortUrl =
        details.shortUrl ||
        buildShortNavigationUrl(publicBaseUrl(process.env), details.qrToken);
    }
  }

  if (!details.mapsUrl && (details.venue || details.address)) {
    details.mapsUrl = buildMapsUrl(details);
  }
  return details;
}

async function deliverNotification(notification, { force = false } = {}) {
  if (!notification?.id) return null;
  try {
    const [rows] = await pool.query('SELECT * FROM notifications_log WHERE id = ?', [
      notification.id,
    ]);
    if (!rows.length) return null;
    const row = rows[0];

    // Idempotent: a completed or honestly-simulated row is never re-sent unless
    // an administrator explicitly asks for a retry.
    if (!force && ['SENT', 'SIMULATED'].includes(row.status)) return row;

    const provider =
      row.channel === 'SMS' ? providers.sms : row.channel === 'PUSH' ? providers.push : providers.email;
    const subscriptions = row.channel === 'PUSH'
      ? await loadPushSubscriptions(pool, row.user_id)
      : [];
    if (row.channel === 'PUSH' && !subscriptions.length) {
      // The mirror is only created when a device exists; this guards a race
      // where the browser revoked the subscription before delivery started.
      await updateNotificationStatus(row.id, 'SIMULATED', {
        lastError: 'No subscribed browser device remained at delivery time.',
      });
      return { ...row, status: 'SIMULATED' };
    }
    const details = await hydrateNotificationDetails(row);
    const built = buildMessages(row.type, details, { qrCid: 'chsc-ticket' });

    if (!provider.live) {
      // Sandbox is an honest audit state, not a provider delivery.
      console.log(
        `[GATEWAY ${row.channel} · ${provider.name}] → ${redactRecipient(row.recipient)} (message omitted)`,
      );
      await updateNotificationStatus(row.id, 'SIMULATED', {
        attempts: Number(row.attempts || 0),
        lastError: null,
      });
      return { ...row, status: 'SIMULATED' };
    }

    if (!row.recipient) {
      await updateNotificationStatus(row.id, 'FAILED', {
        lastError: 'No recipient on file for this channel.',
      });
      return { ...row, status: 'FAILED' };
    }

    let attachments = [];
    if (row.channel === 'EMAIL' && QRCode && details.qrToken) {
      try {
        const qrPayload = buildTicketQrPayload(details.mapsUrl, details.qrToken);
        const png = await QRCode.toBuffer(qrPayload, {
          type: 'png',
          width: 420,
          margin: 1,
          errorCorrectionLevel: 'M',
          color: { dark: '#04310f', light: '#ffffff' },
        });
        attachments = [{ filename: 'chsc-pass.png', content: png, cid: 'chsc-ticket' }];
      } catch (qrError) {
        console.warn('[email qr]', qrError.message);
      }
    }

    let lastError = null;
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      await updateNotificationStatus(row.id, 'QUEUED', { attempts: attempt });
      try {
        const result = await provider.send({
          to: row.recipient,
          subject: built.subject,
          text: row.channel === 'SMS' ? built.sms : built.text,
          html: row.channel === 'EMAIL' ? built.html : undefined,
          attachments,
          replyTo: process.env.MAIL_REPLY_TO || undefined,
          ...(row.channel === 'PUSH'
            ? { subscriptions, url: pushTargetUrl(process.env) }
            : {}),
        });
        if (result.expired?.length) await prunePushSubscriptions(pool, result.expired);
        const finalStatus = result.simulated ? 'SIMULATED' : 'SENT';
        await updateNotificationStatus(row.id, finalStatus, {
          attempts: attempt,
          lastError: null,
          providerMessageId: result.reference || null,
        });
        return { ...row, status: finalStatus, attempts: attempt };
      } catch (error) {
        lastError = error;
        console.warn(
          `[gateway delivery ${row.channel} attempt ${attempt}/${MAX_DELIVERY_ATTEMPTS}]`,
          String(error.message || error).slice(0, 200),
        );
        if (attempt < MAX_DELIVERY_ATTEMPTS) await sleep(1000 * 2 ** (attempt - 1));
      }
    }

    await updateNotificationStatus(row.id, 'FAILED', {
      attempts: MAX_DELIVERY_ATTEMPTS,
      lastError: lastError?.message || 'Provider rejected the message.',
    });
    return { ...row, status: 'FAILED', lastError: lastError?.message || null };
  } catch (error) {
    console.warn('[gateway delivery]', error.message);
    await updateNotificationStatus(notification.id, 'FAILED', { lastError: error.message });
    return null;
  }
}

/**
 * Mirror a real booking/reminder event to the patient's enabled browser devices.
 * A push row is created only when at least one live subscription exists, so a
 * user who never opted in never receives a failed or fabricated delivery row.
 */
async function queueDevicePush(notification) {
  if (!notification?.userId || !providers.push.live) return null;
  const subscriptions = await loadPushSubscriptions(pool, notification.userId);
  if (!subscriptions.length) return null;

  const rowLike = {
    booking_id: notification.bookingId || null,
    user_id: notification.userId,
    payload: notification.payload || null,
  };
  const details = await hydrateNotificationDetails(rowLike);
  const built = buildMessages(notification.type, details, { qrCid: 'chsc-ticket' });
  const dedupeKey = notification.dedupeKey
    ? notification.dedupeKey.replace(/:(EMAIL|SMS):/, ':PUSH:')
    : notificationDedupeKey({
        bookingId: notification.bookingId,
        userId: notification.userId,
        type: notification.type,
        channel: 'PUSH',
      });

  const created = await insertNotification(pool, {
    bookingId: notification.bookingId,
    userId: notification.userId,
    channel: 'PUSH',
    type: notification.type,
    recipient: `device:${notification.userId}`,
    subject: built.subject,
    message: String(built.text).slice(0, 480),
    dedupeKey,
    payload: { ...details, devicePush: true },
  });
  if (!created.duplicate) {
    const safe = redactNotificationForSocket(created);
    emitBounded(io, 'gateway:message', safe);
    emitBounded(io, 'notification:new', safe);
    deliverNotification(created);
  }
  return created;
}

function publishNotifications(notifications = []) {
  for (const notification of notifications) {
    if (!notification || notification.duplicate) continue;
    // The live Gateway Interceptor Drawer listens to a PII-free summary.
    const safe = redactNotificationForSocket(notification);
    emitBounded(io, 'gateway:message', safe);
    emitBounded(io, 'notification:new', safe);
    deliverNotification(notification);
    queueDevicePush(notification).catch((error) => {
      console.warn('[device push mirror]', String(error.message || error).slice(0, 200));
    });
    // The inbox is source of truth. Every real outbound message gets one
    // matching live row so the bell can never show an event that was not sent.
    const recipientUserId = notification.userId || notification.user_id;
    if (recipientUserId) {
      insertInAppNotification(pool, {
        userId: recipientUserId,
        type: notification.type,
        message: notification.message,
      }).catch((error) => {
        console.warn('[in-app mirror]', String(error.message || error).slice(0, 200));
      });
    }
  }
}

/** Every socket emission goes through a byte-size guard. */
function emitBounded(target, event, payload) {
  target.emit(event, limitSocketPayload(payload));
}

/** Booking summaries broadcast to rooms never contain patient identifiers. */
function safeSocketBooking(booking = {}) {
  return {
    id: booking.id,
    tokenNumber: booking.token_number ?? booking.tokenNumber,
    status: booking.status,
    campId: booking.camp_id ?? booking.campId,
    checkedInAt: booking.checked_in_at ?? booking.checkedInAt,
  };
}

/**
 * Camp room authorization. Organizers/admins manage any camp; other staff must
 * be assigned to that camp; patients must hold a booking there. Anonymous
 * sockets are rejected before connection by the handshake middleware.
 */
async function canJoinCampRoom(user, campId, conn = pool) {
  if (!user || !user.id || !user.role) return false;
  const id = Number(campId);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (user.role === 'ADMIN') return true;

  // Organizers can only access camps they own or are explicitly assigned to.
  // This keeps check-in, queue, attendance and live socket rooms scoped to
  // real responsibility instead of exposing every camp in the system.
  if (user.role === 'ORGANIZER') {
    const [rows] = await conn.query(
      `SELECT 1 FROM camps WHERE id = ? AND created_by = ?
       UNION
       SELECT 1 FROM staff_assignments WHERE camp_id = ? AND user_id = ? LIMIT 1`,
      [id, user.id, id, user.id],
    );
    return rows.length > 0;
  }

  if (user.role === 'PATIENT') {
    const [rows] = await conn.query(
      'SELECT 1 FROM bookings WHERE patient_id = ? AND camp_id = ? LIMIT 1',
      [user.id, id],
    );
    return rows.length > 0;
  }

  if (['DOCTOR', 'VOLUNTEER', 'NURSE', 'COORDINATOR'].includes(user.role)) {
    const [rows] = await conn.query(
      'SELECT 1 FROM staff_assignments WHERE user_id = ? AND camp_id = ? LIMIT 1',
      [user.id, id],
    );
    return rows.length > 0;
  }
  return false;
}

/**
 * Camp management scope. Admins manage all camps. Organizers and assigned
 * clinical staff manage camps they own or are explicitly assigned to. This is
 * shared by control room, checklists, waitlists, lookups and camp-day writes.
 */
async function canManageCamp(user, campId, conn = pool) {
  if (!user || !user.id || !user.role) return false;
  if (user.role === 'ADMIN') return true;
  const id = Number(campId);
  if (!Number.isInteger(id) || id <= 0) return false;

  if (user.role === 'ORGANIZER') {
    const [rows] = await conn.query(
      `SELECT 1 FROM camps WHERE id = ? AND created_by = ?
       UNION
       SELECT 1 FROM staff_assignments WHERE camp_id = ? AND user_id = ? LIMIT 1`,
      [id, user.id, id, user.id],
    );
    return rows.length > 0;
  }

  if (['DOCTOR', 'VOLUNTEER', 'NURSE', 'COORDINATOR'].includes(user.role)) {
    const [rows] = await conn.query(
      'SELECT 1 FROM staff_assignments WHERE user_id = ? AND camp_id = ? LIMIT 1',
      [user.id, id],
    );
    return rows.length > 0;
  }
  return false;
}

/* ---------------------------------------------------------------------------
 * Slot generation & camp bundle queries
 * ------------------------------------------------------------------------- */

function buildSlotPlan(startTime, endTime, slotDurationMins, totalCapacity) {
  const start = parseTimeToMinutes(startTime);
  const end = parseTimeToMinutes(endTime);
  const duration = Number(slotDurationMins);
  const capacity = Number(totalCapacity);

  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new ApiError(400, 'startTime and endTime must be HH:MM.', 'INVALID_TIME');
  }
  if (!Number.isFinite(duration) || duration < 5) {
    throw new ApiError(400, 'slotDurationMins must be at least 5.', 'INVALID_DURATION');
  }
  if (!Number.isFinite(capacity) || capacity < 1) {
    throw new ApiError(400, 'totalCapacity must be a positive integer.', 'INVALID_CAPACITY');
  }
  if (end <= start) {
    throw new ApiError(400, 'endTime must be after startTime.', 'INVALID_INTERVAL');
  }

  // k = floor((T_end - T_start) / Δt)
  const k = Math.floor((end - start) / duration);
  if (k < 1) {
    throw new ApiError(400, 'The camp interval is shorter than one slot.', 'INVALID_INTERVAL');
  }
  if (capacity < k) {
    throw new ApiError(
      400,
      `Capacity (${capacity}) must be at least the number of slots (${k}).`,
      'CAPACITY_TOO_SMALL',
    );
  }

  // base = floor(C_camp / k); remainder = C_camp mod k
  const base = Math.floor(capacity / k);
  const remainder = capacity % k;

  return Array.from({ length: k }, (_, index) => {
    const slotStart = start + index * duration;
    const slotEnd = slotStart + duration;
    return {
      slotIndex: index + 1,
      startTime: minutesToTime(slotStart),
      endTime: minutesToTime(slotEnd),
      capacity: base + (index < remainder ? 1 : 0),
    };
  });
}

async function loadCampBundle(campId, conn = pool) {
  const [campRows] = await conn.query(
    `SELECT c.*, u.name AS creator_name,
       (SELECT COALESCE(SUM(s.capacity), 0) FROM slots s WHERE s.camp_id = c.id) AS slot_capacity,
       (SELECT COALESCE(SUM(s.booked_count), 0) FROM slots s WHERE s.camp_id = c.id) AS booked_total,
       (SELECT COUNT(*) FROM waitlist w WHERE w.camp_id = c.id AND w.status = 'WAITING') AS waiting_total,
       (SELECT COUNT(*) FROM staff_assignments sa WHERE sa.camp_id = c.id) AS staff_total
     FROM camps c
     LEFT JOIN users u ON u.id = c.created_by
     WHERE c.id = ?`,
    [campId],
  );
  if (!campRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');

  const [slotRows] = await conn.query(
    `SELECT s.*,
       (SELECT COUNT(*) FROM waitlist w WHERE w.slot_id = s.id AND w.status = 'WAITING') AS waiting_count
     FROM slots s WHERE s.camp_id = ? ORDER BY s.slot_index`,
    [campId],
  );
  const [staffRows] = await conn.query(
    `SELECT sa.*, u.name
     FROM staff_assignments sa JOIN users u ON u.id = sa.user_id
     WHERE sa.camp_id = ? ORDER BY sa.role_at_camp, u.name`,
    [campId],
  );

  const camp = publicCamp(campRows[0]);
  camp.slots = slotRows.map(publicSlot);
  camp.staff = staffRows.map(publicStaff);
  camp.loadWarnings = camp.staff
    .filter((member) => member.loadWarning)
    .map((member) => ({
      staffId: member.id,
      name: member.name,
      roleAtCamp: member.roleAtCamp,
      expected: member.expectedLoadPerHour,
      threshold: member.maxPatientsPerHour,
      message: `${member.name} assigned ${member.expectedLoadPerHour} patients/hr — exceeds ${member.maxPatientsPerHour}/hr safe threshold.`,
    }));
  return camp;
}

async function loadAllCampBundles() {
  return (await loadCampCollection()).camps;
}

/**
 * Paginated camp collection in exactly three queries (camps + slots + staff)
 * regardless of page size — no N+1 round trips.
 */
async function loadCampCollection({ where = `c.status IN ('PUBLISHED','COMPLETED')`, params = [], limit = null, offset = 0, orderBy = 'c.camp_date ASC, c.start_time ASC, c.id ASC' } = {}) {
  const paged = Number.isFinite(limit);
  const [campRows] = await pool.query(
    `SELECT c.*, u.name AS creator_name,
       (SELECT COALESCE(SUM(s.capacity), 0) FROM slots s WHERE s.camp_id = c.id) AS slot_capacity,
       (SELECT COALESCE(SUM(s.booked_count), 0) FROM slots s WHERE s.camp_id = c.id) AS booked_total,
       (SELECT COUNT(*) FROM waitlist w WHERE w.camp_id = c.id AND w.status = 'WAITING') AS waiting_total,
       (SELECT COUNT(*) FROM staff_assignments sa WHERE sa.camp_id = c.id) AS staff_total
     FROM camps c
     LEFT JOIN users u ON u.id = c.created_by
     WHERE ${where}
     ORDER BY ${orderBy}
     ${paged ? 'LIMIT ? OFFSET ?' : ''}`,
    paged ? [...params, limit, offset] : params,
  );

  const [[countRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM camps c WHERE ${where}`,
    params,
  );
  const total = Number(countRow.total);

  if (!campRows.length) return { camps: [], total };

  const ids = campRows.map((row) => row.id);
  const [slotRows] = await pool.query(
    `SELECT s.*,
       (SELECT COUNT(*) FROM waitlist w WHERE w.slot_id = s.id AND w.status = 'WAITING') AS waiting_count
     FROM slots s WHERE s.camp_id IN (?) ORDER BY s.camp_id, s.slot_index`,
    [ids],
  );
  const [staffRows] = await pool.query(
    `SELECT sa.*, u.name
     FROM staff_assignments sa JOIN users u ON u.id = sa.user_id
     WHERE sa.camp_id IN (?) ORDER BY sa.camp_id, sa.role_at_camp, u.name`,
    [ids],
  );

  const slotsByCamp = new Map();
  for (const row of slotRows) {
    if (!slotsByCamp.has(row.camp_id)) slotsByCamp.set(row.camp_id, []);
    slotsByCamp.get(row.camp_id).push(publicSlot(row));
  }
  const staffByCamp = new Map();
  for (const row of staffRows) {
    if (!staffByCamp.has(row.camp_id)) staffByCamp.set(row.camp_id, []);
    staffByCamp.get(row.camp_id).push(publicStaff(row));
  }

  const camps = campRows.map((row) => {
    const camp = publicCamp(row);
    camp.slots = slotsByCamp.get(row.id) || [];
    camp.staff = staffByCamp.get(row.id) || [];
    camp.loadWarnings = camp.staff
      .filter((member) => member.loadWarning)
      .map((member) => ({
        staffId: member.id,
        name: member.name,
        roleAtCamp: member.roleAtCamp,
        expected: member.expectedLoadPerHour,
        threshold: member.maxPatientsPerHour,
        message: `${member.name} assigned ${member.expectedLoadPerHour} patients/hr — exceeds ${member.maxPatientsPerHour}/hr safe threshold.`,
      }));
    return camp;
  });

  return { camps, total };
}

/* ---------------------------------------------------------------------------
 * Queue snapshot + analytics + advisor helpers
 * ------------------------------------------------------------------------- */

async function getQueueSnapshot(campId) {
  const [rows] = await pool.query(
    `SELECT b.id, b.token_number, b.status, b.checked_in_at,
            u.name AS patient_name, s.start_time, s.end_time
     FROM bookings b
     JOIN users u ON u.id = b.patient_id
     JOIN slots s ON s.id = b.slot_id
         WHERE b.camp_id = ? AND b.status = 'CHECKED_IN'
         ORDER BY b.checked_in_at ASC, b.id ASC`,
      [campId],
    );

    const now = Date.now();
  const checkedIn = rows.map((row) => {
    const checked = row.checked_in_at ? new Date(row.checked_in_at).getTime() : now;
    return {
      id: row.id,
      tokenNumber: row.token_number,
      patientName: maskName(row.patient_name),
      checkedInAt: row.checked_in_at,
      slot: `${formatTime12(row.start_time)} – ${formatTime12(row.end_time)}`,
      waitedMinutes: Math.max(0, Math.round((now - checked) / 60000)),
    };
  });

  const waits = checkedIn.map((item) => item.waitedMinutes);
  const averageWaitMinutes = waits.length
    ? Math.round(waits.reduce((sum, value) => sum + value, 0) / waits.length)
    : 0;

  return {
    campId: Number(campId),
    current: checkedIn[0] || null,
    next: checkedIn.slice(1, 5),
    totalCheckedIn: checkedIn.length,
    averageWaitMinutes,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Emit both queue shapes: the original compact queue for existing screens and
 * the extended service queue (ETA, per-service progress, notes) for Camp Day.
 */
async function emitQueueUpdate(campId) {
  const legacy = await getQueueSnapshot(campId);
  emitBounded(io.to(`camp:${campId}`), 'queue:updated', legacy);
  try {
    const service = await getServiceQueueSnapshot(campId);
    emitBounded(io.to(`camp:${campId}`), 'service:queue:updated', service);
  } catch (error) {
    console.warn('[service queue emit]', String(error.message || error).slice(0, 200));
  }
  return legacy;
}

async function buildAnalytics() {
  const [[patientCount]] = await pool.query(
    `SELECT COUNT(*) AS total FROM users WHERE role = 'PATIENT' AND is_active = 1`,
  );
  const [[promotedCount]] = await pool.query(
    `SELECT COUNT(*) AS total FROM waitlist WHERE status = 'PROMOTED'`,
  );
  const [[feedbackSummary]] = await pool.query(
    `SELECT COUNT(*) AS responses,
            COALESCE(ROUND(AVG(rating), 2), 0) AS averageRating
       FROM feedback`,
  );
  const [[serviceSummary]] = await pool.query(
    `SELECT COUNT(*) AS records FROM service_records`,
  );
  const [campRows] = await pool.query(
    `SELECT c.id, c.title, c.venue, c.camp_date, c.status, c.total_capacity, c.physical_capacity,
       (SELECT COALESCE(SUM(s.capacity), 0) FROM slots s WHERE s.camp_id = c.id) AS slot_capacity,
       (SELECT COALESCE(SUM(s.booked_count), 0) FROM slots s WHERE s.camp_id = c.id) AS booked_total
     FROM camps c
     WHERE c.status IN ('PUBLISHED','COMPLETED')
     ORDER BY c.camp_date ASC`,
  );
  const [statusRows] = await pool.query(
    `SELECT b.camp_id, b.status, COUNT(*) AS total
     FROM bookings b
     JOIN camps c ON c.id = b.camp_id
     WHERE c.status = 'COMPLETED'
       AND b.status IN ('CHECKED_IN','COMPLETED','NO_SHOW')
     GROUP BY b.camp_id, b.status`,
  );
  const [hourRows] = await pool.query(
    `SELECT HOUR(s.start_time) AS hour_of_day,
            SUM(s.booked_count) AS booked,
            SUM(s.capacity) AS capacity
     FROM slots s JOIN camps c ON c.id = s.camp_id
     WHERE c.status = 'PUBLISHED'
     GROUP BY HOUR(s.start_time)
     ORDER BY hour_of_day`,
  );

  const statusMap = new Map();
  for (const row of statusRows) {
    if (!statusMap.has(row.camp_id)) statusMap.set(row.camp_id, {});
    statusMap.get(row.camp_id)[row.status] = Number(row.total);
  }

  const bookingsVsCapacity = campRows.map((camp) => ({
    camp: camp.title
      .replace(' Community Health Camp', '')
      .replace(' Primary Health Camp', '')
      .replace(' (Completed)', ''),
    short: camp.venue.split(' ')[0],
    bookings: Number(camp.booked_total || 0),
    capacity: Number(camp.slot_capacity || camp.total_capacity || 0),
    date: camp.camp_date,
    status: camp.status,
    provenance: 'live-mysql',
  }));

  const attendanceVsNoShow = campRows
    .filter((camp) => camp.status === 'COMPLETED')
    .map((camp) => {
      const counts = statusMap.get(camp.id) || {};
      return {
        camp: camp.venue.split(' ')[0],
        attended: Number(counts.CHECKED_IN || 0) + Number(counts.COMPLETED || 0),
        noShow: Number(counts.NO_SHOW || 0),
        provenance: 'live-mysql',
      };
    });

  const hourlyUtilisation = hourRows.map((row) => ({
    hour: `${String(row.hour_of_day).padStart(2, '0')}:00`,
    utilisation: Number(row.capacity)
      ? Math.round((Number(row.booked) / Number(row.capacity)) * 100)
      : 0,
    booked: Number(row.booked),
    capacity: Number(row.capacity),
    provenance: 'live-mysql',
  }));

  let attended = 0;
  let noShow = 0;
  statusRows.forEach((row) => {
    if (row.status === 'NO_SHOW') noShow += Number(row.total);
    else attended += Number(row.total);
  });
  const completedTotal = attended + noShow;
  const noShowRate = completedTotal ? (noShow / completedTotal) * 100 : 0;
  const attendanceRate = completedTotal ? (attended / completedTotal) * 100 : 0;

  return {
    kpis: {
      totalRegistered: Number(patientCount.total),
      attendanceRate: Number(attendanceRate.toFixed(1)),
      waitlistPromotions: Number(promotedCount.total),
      totalBookings: statusRows.reduce((sum, row) => sum + Number(row.total), 0),
      noShowRate: Number(noShowRate.toFixed(1)),
      feedbackResponses: Number(feedbackSummary.responses || 0),
      averageFeedbackRating: Number(feedbackSummary.averageRating || 0),
      serviceRecords: Number(serviceSummary.records || 0),
    },
    bookingsVsCapacity,
    attendanceVsNoShow,
    hourlyUtilisation,
    meta: {
      generatedAt: new Date().toISOString(),
      engine: 'MySQL aggregate queries',
      isolation: 'READ COMMITTED + explicit row locks for writes',
      provenance: 'live-mysql',
      note: 'All analytics values are computed from live database rows. Empty periods return zero rather than invented figures.',
    },
  };
}

async function buildCapacityAdvisor(physicalCapacity = 100, alphaMax = ALPHA_MAX) {
  const [[historical]] = await pool.query(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN b.status = 'NO_SHOW' THEN 1 ELSE 0 END) AS no_shows
     FROM bookings b
     JOIN camps c ON c.id = b.camp_id
     WHERE c.status = 'COMPLETED'
       AND b.status IN ('CHECKED_IN','COMPLETED','NO_SHOW')`,
  );
  const total = Number(historical.total || 0);
  const noShows = Number(historical.no_shows || 0);
  const p = total > 0 ? noShows / total : 0;
  const cPhys = Math.max(1, Number(physicalCapacity) || 100);
  const cap = Number(alphaMax) >= 0 ? Number(alphaMax) : ALPHA_MAX;
  const rawRecommendation = Math.ceil(cPhys / Math.max(0.01, 1 - p));
  const safetyCeiling = Math.floor(cPhys * (1 + cap));
  const recommended = Math.max(cPhys, Math.min(rawRecommendation, safetyCeiling));
  const buffer = recommended - cPhys;
  const expectedAttendance = recommended * (1 - p);
  const expectedDoctorUtilisation = Math.min(
    100,
    Number(((expectedAttendance / cPhys) * 100).toFixed(1)),
  );

  return {
    badge: 'Rule-Based Statistical Heuristic — NOT Black-Box AI/ML',
    formula: 'min( ceil(C_phys / (1 - p)), floor(C_phys × (1 + α_max)) )',
    sampleSize: total,
    noShows,
    noShowRate: Number((p * 100).toFixed(1)),
    physicalCapacity: cPhys,
    alphaMax: cap,
    rawRecommendation,
    safetyCeiling,
    recommended,
    buffer,
    expectedAttendance: Number(expectedAttendance.toFixed(1)),
    expectedDoctorUtilisation,
    interpretation:
      'The advisor only reallocates a bounded safety buffer. Clinical judgement and venue constraints remain authoritative.',
  };
}

/* ---------------------------------------------------------------------------
 * Ops readiness — delivery configuration + camp run-readiness
 *
 * Every value is derived from live rows or from the presence (never the value)
 * of an environment variable. No score is estimated; the checks and their
 * weights are printed next to the result.
 * ------------------------------------------------------------------------- */

function groupByCamp(rows, build) {
  const map = new Map();
  for (const row of rows) map.set(Number(row.camp_id), build(row));
  return map;
}

async function buildOpsReadiness() {
  const [campRows] = await pool.query(
    `SELECT id, title, status, venue, address, city, latitude, longitude,
            camp_date, start_time, end_time, total_capacity, physical_capacity
       FROM camps
      WHERE status IN ('DRAFT','PUBLISHED')
      ORDER BY camp_date ASC, id ASC
      LIMIT 200`,
  );

  const [slotRows] = await pool.query(
    `SELECT s.camp_id, COUNT(*) AS slots,
            COALESCE(SUM(s.capacity), 0) AS capacity,
            SUM(CASE WHEN TIMESTAMP(c.camp_date, s.end_time) >= NOW() THEN 1 ELSE 0 END) AS future
       FROM slots s
       JOIN camps c ON c.id = s.camp_id
      GROUP BY s.camp_id`,
  );
  const slotMap = groupByCamp(slotRows, (row) => ({
    count: Number(row.slots || 0),
    capacity: Number(row.capacity || 0),
    future: Number(row.future || 0),
  }));

  const [bookingRows] = await pool.query(
    `SELECT camp_id,
            SUM(status IN ('HELD','CONFIRMED','CHECKED_IN','COMPLETED')) AS active,
            SUM(status = 'CHECKED_IN') AS checked_in,
            SUM(status = 'HELD' AND hold_expires_at IS NOT NULL AND hold_expires_at < NOW()) AS stuck_holds
       FROM bookings
      GROUP BY camp_id`,
  );
  const bookingMap = groupByCamp(bookingRows, (row) => ({
    active: Number(row.active || 0),
    checkedIn: Number(row.checked_in || 0),
    stuckHolds: Number(row.stuck_holds || 0),
  }));

  const [waitRows] = await pool.query(
    `SELECT camp_id, SUM(status = 'WAITING') AS waiting FROM waitlist GROUP BY camp_id`,
  );
  const waitMap = groupByCamp(waitRows, (row) => Number(row.waiting || 0));

  const [staffRows] = await pool.query(
    `SELECT camp_id,
            SUM(role_at_camp = 'DOCTOR') AS doctors,
            SUM(role_at_camp = 'VOLUNTEER') AS volunteers,
            COUNT(*) AS total
       FROM staff_assignments
      GROUP BY camp_id`,
  );
  const staffMap = groupByCamp(staffRows, (row) => ({
    doctors: Number(row.doctors || 0),
    volunteers: Number(row.volunteers || 0),
    total: Number(row.total || 0),
  }));

  const [notifRows] = await pool.query(
    `SELECT b.camp_id,
            SUM(n.status = 'SENT') AS sent,
            SUM(n.status = 'SIMULATED') AS simulated,
            SUM(n.status = 'FAILED') AS failed
       FROM notifications_log n
       JOIN bookings b ON b.id = n.booking_id
      GROUP BY b.camp_id`,
  );
  const notifMap = groupByCamp(notifRows, (row) => ({
    sent: Number(row.sent || 0),
    simulated: Number(row.simulated || 0),
    failed: Number(row.failed || 0),
  }));

  const [overRows] = await pool.query(
    `SELECT s.camp_id, COUNT(*) AS slots
       FROM slots s
       JOIN (
         SELECT slot_id, COUNT(*) AS booked
           FROM bookings
          WHERE status IN ('CONFIRMED','CHECKED_IN','COMPLETED')
          GROUP BY slot_id
       ) b ON b.slot_id = s.id
      WHERE b.booked > s.capacity
      GROUP BY s.camp_id`,
  );
  const overMap = groupByCamp(overRows, (row) => Number(row.slots || 0));

  const [[stuckRow]] = await pool.query(
    `SELECT COUNT(*) AS total FROM bookings
      WHERE status = 'HELD' AND hold_expires_at IS NOT NULL AND hold_expires_at < NOW()`,
  );
  const [[notifStatusRow]] = await pool.query(
    `SELECT SUM(status = 'SENT') AS sent,
            SUM(status = 'SIMULATED') AS simulated,
            SUM(status = 'FAILED') AS failed
       FROM notifications_log`,
  );
  const [[pushDeviceRow]] = await pool.query(
    'SELECT COUNT(*) AS total FROM push_subscriptions',
  );
  const [[unnotifiedRow]] = await pool.query(
    `SELECT COUNT(*) AS total
       FROM bookings b
      WHERE b.status IN ('CONFIRMED','CHECKED_IN','COMPLETED')
        AND NOT EXISTS (
          SELECT 1 FROM notifications_log n
           WHERE n.booking_id = b.id AND n.type = 'BOOKING_CONFIRMED'
        )`,
  );

  const today = isoDate(new Date());
  let campsWithoutDoctor = 0;
  let campsWithoutVolunteer = 0;
  let campsWithoutSlots = 0;
  let oversubscribedSlots = 0;

  const camps = campRows.map((row) => {
    const slots = slotMap.get(Number(row.id)) || { count: 0, capacity: 0, future: 0 };
    const staff = staffMap.get(Number(row.id)) || { doctors: 0, volunteers: 0, total: 0 };
    const bookings = bookingMap.get(Number(row.id)) || { active: 0, checkedIn: 0, stuckHolds: 0 };
    const notifications = notifMap.get(Number(row.id)) || { sent: 0, simulated: 0, failed: 0 };
    const oversubscribed = overMap.get(Number(row.id)) || 0;

    const evaluation = evaluateCamp({
      camp: {
        id: row.id,
        title: row.title,
        status: row.status,
        venue: row.venue,
        address: row.address,
        city: row.city,
        latitude: row.latitude,
        longitude: row.longitude,
        campDate: row.camp_date,
        totalCapacity: row.total_capacity,
      },
      slots,
      staff,
      bookings,
      notifications: { ...notifications, failed: notifications.failed },
      oversubscribedSlots: oversubscribed,
      today,
    });

    const isPublished = String(row.status).toUpperCase() === 'PUBLISHED';
    if (isPublished && staff.doctors === 0) campsWithoutDoctor += 1;
    if (isPublished && staff.volunteers === 0) campsWithoutVolunteer += 1;
    if (isPublished && slots.count === 0) campsWithoutSlots += 1;
    oversubscribedSlots += oversubscribed;

    return {
      id: Number(row.id),
      title: row.title,
      status: row.status,
      campDate: isoDate(row.camp_date),
      startTime: row.start_time,
      endTime: row.end_time,
      venue: row.venue,
      address: row.address,
      city: row.city,
      hasCoordinates: row.latitude !== null && row.longitude !== null,
      mapsUrl: buildMapsUrl(row),
      capacity: Number(row.total_capacity || 0),
      physicalCapacity: Number(row.physical_capacity || 0),
      slots,
      staff,
      bookings: { ...bookings, waitlisted: waitMap.get(Number(row.id)) || 0 },
      notifications,
      score: evaluation.score,
      band: evaluation.band,
      headline: evaluation.headline,
      blockers: evaluation.blockers,
      warnings: evaluation.warnings,
      checks: evaluation.checks,
    };
  });

  const providers = providerReadiness(process.env);

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    providers,
    integrity: {
      stuckHolds: Number(stuckRow.total || 0),
      sentNotifications: Number(notifStatusRow.sent || 0),
      simulatedNotifications: Number(notifStatusRow.simulated || 0),
      failedNotifications: Number(notifStatusRow.failed || 0),
      browserDevices: Number(pushDeviceRow.total || 0),
      unnotifiedConfirmedBookings: Number(unnotifiedRow.total || 0),
      oversubscribedSlots,
      campsWithoutDoctor,
      campsWithoutVolunteer,
      campsWithoutSlots,
      publishedCamps: camps.filter((camp) => String(camp.status).toUpperCase() === 'PUBLISHED').length,
    },
    camps,
    meta: {
      engine: 'Rule-based readiness checks over live MySQL rows',
      scope: 'DRAFT and PUBLISHED camps only; completed camps are archived history.',
      weights:
        'Missing location −25 · no future slots −25 · no doctor −20 · oversubscribed slot −20 · zero capacity −15 · past published date −15 · no volunteer −10 · failed notifications −10 · expired holds −5 · capacity mismatch −5 · sandbox-only delivery −5.',
      note:
        'Provider readiness reflects variable presence only; secret values are never returned. Sandbox is an honest audit state, not a delivery.',
      provenance: 'live-mysql',
    },
  };
}

/* ---------------------------------------------------------------------------
 * Reminder sweep
 * ------------------------------------------------------------------------- */

async function runReminderSweep(trigger = 'cron') {
  const result = await remindersEngine.runReminderSweep({ pool, providers });
  emitBounded(io, 'reminders:sweep', { trigger, ...result });
  return result;
}

const REMINDER_CRON = String(process.env.REMINDER_CRON || '* * * * *');
if (process.env.NODE_ENV !== 'test' && REMINDER_CRON !== 'off') {
  cron.schedule(REMINDER_CRON, () => {
    runReminderSweep('cron').catch((error) => console.warn('[reminder cron]', error.message));
  });
}

// One sweep handles both abandoned booking holds and unclaimed waitlist
// promotions. It is idempotent and safe to run from several workers because
// rows are claimed with FOR UPDATE SKIP LOCKED.
if (process.env.NODE_ENV !== 'test' && HOLD_EXPIRY_CRON !== 'off') {
  cron.schedule(HOLD_EXPIRY_CRON, () => {
    runHoldExpirySweep('cron').catch((error) => console.warn('[hold expiry cron]', error.message));
  });
}

/* ---------------------------------------------------------------------------
 * FREE DEVICE ALERTS — Web Push / VAPID
 * No paid SMS gateway is involved. The browser issues the subscription and the
 * browser vendor delivers the encrypted notification for free.
 * ------------------------------------------------------------------------- */

app.get('/api/push/config', (_req, res) => {
  res.json({
    ok: true,
    enabled: Boolean(providers.push.live),
    publicKey: providers.push.publicKey || null,
    subject: providers.push.live ? pushTargetUrl(process.env) : null,
    note: providers.push.live
      ? 'Browser push is free. Each device grants its own notification permission.'
      : 'VAPID keys are not configured; browser alerts are unavailable.',
  });
});

app.get(
  '/api/push/devices',
  authenticate,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      'SELECT id, endpoint, created_at, updated_at FROM push_subscriptions WHERE user_id = ? ORDER BY id ASC',
      [req.user.id],
    );
    res.json({ ok: true, enabled: Boolean(providers.push.live), devices: rows.map(publicPushDevice) });
  }),
);

app.post(
  '/api/push/subscriptions',
  authenticate,
  asyncHandler(async (req, res) => {
    let subscription;
    try {
      subscription = parsePushSubscription(req.body);
    } catch (error) {
      throw new ApiError(400, error.message, error.code || 'VALIDATION');
    }
    const [result] = await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id), p256dh = VALUES(p256dh), auth = VALUES(auth)`,
      [req.user.id, subscription.endpoint, subscription.p256dh, subscription.auth],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'PUSH_DEVICE_ENABLED',
      targetType: 'device',
      targetId: Number(result.insertId) || null,
      after: { endpointHost: new URL(subscription.endpoint).hostname },
    });
    res.status(201).json({ ok: true, deviceId: Number(result.insertId) || null, enabled: Boolean(providers.push.live) });
  }),
);

app.delete(
  '/api/push/subscriptions',
  authenticate,
  asyncHandler(async (req, res) => {
    const endpoint = String(req.body?.endpoint || '').trim();
    if (!validPushEndpoint(endpoint)) {
      throw new ApiError(400, 'endpoint must be a supported HTTPS browser push service URL.', 'VALIDATION');
    }
    const [result] = await pool.query(
      'DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?',
      [req.user.id, endpoint],
    );
    if (!Number(result.affectedRows)) {
      throw new ApiError(404, 'That device subscription was not found on this account.', 'DEVICE_NOT_FOUND');
    }
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'PUSH_DEVICE_DISABLED',
      targetType: 'device',
      targetId: null,
      after: { endpointHost: new URL(endpoint).hostname },
    });
    res.json({ ok: true, removed: Number(result.affectedRows) });
  }),
);

app.post(
  '/api/push/test',
  authenticate,
  asyncHandler(async (req, res) => {
    const subscriptions = await loadPushSubscriptions(pool, req.user.id);
    const testedAt = new Date().toISOString();
    if (!providers.push.live) {
      // Even a refused attempt is recorded — a silent failure looks like delivery.
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'DELIVERY_TEST_FAILED',
        targetType: 'provider',
        targetId: null,
        after: {
          channel: 'PUSH',
          provider: providers.push.name,
          error: 'PROVIDER_NOT_CONFIGURED',
          testedAt,
        },
      });
      throw new ApiError(
        409,
        'Browser push is not configured on the backend. Nothing was sent.',
        'PROVIDER_NOT_CONFIGURED',
        { channel: 'PUSH', provider: providers.push.name },
      );
    }
    if (!subscriptions.length) {
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'DELIVERY_TEST_FAILED',
        targetType: 'provider',
        targetId: null,
        after: { channel: 'PUSH', provider: providers.push.name, error: 'NO_DEVICE', testedAt },
      });
      throw new ApiError(
        409,
        'No browser alert is enabled on this account. Open Settings → Browser alerts and enable this device first.',
        'NO_DEVICE',
        { channel: 'PUSH' },
      );
    }
    const text =
      `CHSC browser alert test at ${testedAt}. ` +
      'This free device notification contains no booking, patient or clinical data.';
    try {
      const result = await providers.push.send({
        subscriptions,
        subject: 'CHSC browser alert test',
        text,
        url: pushTargetUrl(process.env),
      });
      if (result.expired?.length) await prunePushSubscriptions(pool, result.expired);
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'DELIVERY_TEST',
        targetType: 'provider',
        targetId: null,
        after: {
          channel: 'PUSH',
          provider: providers.push.name,
          simulated: false,
          accepted: result.accepted,
          reference: result.reference,
          testedAt,
        },
      });
      res.json({
        ok: true,
        channel: 'PUSH',
        provider: providers.push.name,
        live: true,
        simulated: false,
        delivered: true,
        accepted: result.accepted,
        reference: result.reference || null,
        recipient: `${subscriptions.length} browser device${subscriptions.length === 1 ? '' : 's'}`,
        testedAt,
        message: 'Your browser push service accepted the test alert. Check this device.',
      });
    } catch (error) {
      const reason = String(error?.message || error || 'Push service rejected the message.').slice(0, 300);
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'DELIVERY_TEST_FAILED',
        targetType: 'provider',
        targetId: null,
        after: { channel: 'PUSH', provider: providers.push.name, error: reason, testedAt },
      });
      throw new ApiError(502, `Web Push rejected the test alert: ${reason}`, 'PROVIDER_ERROR', {
        channel: 'PUSH',
        provider: providers.push.name,
      });
    }
  }),
);

/* ---------------------------------------------------------------------------
 * HEALTH & AUTH
 * ------------------------------------------------------------------------- */

app.get('/api/health', async (_req, res) => {
  let db = false;
  let dbVersion = null;
  try {
    const [rows] = await pool.query('SELECT VERSION() AS version');
    db = true;
    dbVersion = rows[0].version;
  } catch (error) {
    dbVersion = error.code || error.message;
  }
  res.status(db ? 200 : 503).json({
    ok: db,
    service: 'CHSC API',
    demoMode: false,
    database: db ? 'connected' : 'offline',
    dbVersion,
    socket: 'ready',
    push: providers.push.live ? 'configured' : 'unconfigured',
    time: new Date().toISOString(),
  });
});

app.post(
  '/api/auth/register',
  limiters.authIp,
  limiters.auth,
  validateBody(schemas.registerSchema),
  asyncHandler(async (req, res) => {
    const {
      name,
      email,
      phone,
      password,
      ageGroup = null,
      preferredLanguage = 'en',
    } = req.body || {};

    if (!name || !email || !phone || !password) {
      throw new ApiError(400, 'Name, email, phone and password are required.', 'VALIDATION');
    }
    if (String(password).length < 8) {
      throw new ApiError(400, 'Password must be at least 8 characters.', 'WEAK_PASSWORD');
    }
    if (!/^[0-9]{10}$/.test(String(phone))) {
      throw new ApiError(400, 'Phone must be a 10-digit Indian mobile number.', 'INVALID_PHONE');
    }
    if (ageGroup && !['18-29', '30-45', '46-60', '60+'].includes(ageGroup)) {
      throw new ApiError(400, 'Invalid age group.', 'INVALID_AGE_GROUP');
    }

    const hash = await bcrypt.hash(String(password), 10);
    try {
      const [result] = await pool.query(
        `INSERT INTO users
           (name, email, phone, password_hash, role, age_group, preferred_language)
         VALUES (?, ?, ?, ?, 'PATIENT', ?, ?)`,
        [
          String(name).trim(),
          String(email).trim().toLowerCase(),
          String(phone).trim(),
          hash,
          ageGroup,
          preferredLanguage === 'kn' ? 'kn' : 'en',
        ],
      );
      const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [result.insertId]);
      const user = safeUser(rows[0]);
      emitBounded(io, 'admin:users-changed', { reason: 'registered', userId: user.id });
      // Registration confirmation goes to the patient's own stored email and
      // phone. Rows are committed before the response; delivery follows async
      // and a gateway or audit failure can never fail the signup itself.
      try {
        publishNotifications(await registrationNotifications(pool, user));
      } catch (notifyError) {
        console.warn('[registration notify]', String(notifyError.message || notifyError).slice(0, 200));
      }
      res.status(201).json({ user, token: signToken({ ...user, token_version: rows[0].token_version }) });
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        throw new ApiError(409, 'Email or phone is already registered.', 'USER_EXISTS');
      }
      throw error;
    }
  }),
);

app.post(
  '/api/auth/login',
  limiters.authIp,
  limiters.auth,
  validateBody(schemas.loginSchema),
  asyncHandler(async (req, res) => {
    const { identifier, email, phone, password } = req.body || {};
    const login = identifier || email || phone;
    if (!login || !password) {
      throw new ApiError(400, 'Email/phone and password are required.', 'VALIDATION');
    }
    const [rows] = await pool.query(
      'SELECT * FROM users WHERE (email = ? OR phone = ?) AND is_active = 1 LIMIT 1',
      [String(login).trim().toLowerCase(), String(login).trim()],
    );
    if (!rows.length || !(await bcrypt.compare(String(password), rows[0].password_hash))) {
      throw new ApiError(401, 'Invalid credentials.', 'INVALID_CREDENTIALS');
    }
    await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = ?', [rows[0].id]);
    const user = safeUser({ ...rows[0], last_login_at: new Date() });
    res.json({ user, token: signToken({ ...user, token_version: rows[0].token_version }) });
  }),
);

app.get(
  '/api/auth/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM users WHERE id = ? AND is_active = 1', [
      req.user.id,
    ]);
    if (!rows.length) throw new ApiError(401, 'User no longer active.', 'USER_INACTIVE');
    res.json({ user: safeUser(rows[0]) });
  }),
);

/* ---------------------------------------------------------------------------
 * ACCOUNT SELF-SERVICE
 * Registration is immutable at signup, but a person who changes phone number
 * or email must be able to correct it — otherwise confirmations and reminders
 * keep going to a dead handset. Both routes are authenticated, password-guarded
 * and rate-limited; a contact change is confirmed on the new channel.
 * ------------------------------------------------------------------------- */

app.post(
  '/api/auth/change-password',
  authenticate,
  limiters.profile,
  validateBody(schemas.changePasswordSchema),
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body;
    const [rows] = await pool.query(
      'SELECT id, name, email, password_hash FROM users WHERE id = ? AND is_active = 1',
      [req.user.id],
    );
    if (!rows.length) throw new ApiError(401, 'User no longer active.', 'USER_INACTIVE');
    const matches = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!matches) throw new ApiError(401, 'Current password is incorrect.', 'INVALID_PASSWORD');

    const hash = await bcrypt.hash(newPassword, 10);
    // Bumping the version revokes every token issued before this change; the
    // caller receives a replacement token in this response and stays signed in.
    await pool.query(
      'UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?',
      [hash, req.user.id],
    );
    const [freshRows] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    const fresh = safeUser(freshRows[0]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CHANGE_PASSWORD',
      targetType: 'user',
      targetId: req.user.id,
      after: { changedAt: new Date().toISOString() },
    });
    try {
      publishNotifications(await passwordChangedNotifications(pool, rows[0]));
    } catch (notifyError) {
      console.warn(
        '[password change notify]',
        String(notifyError.message || notifyError).slice(0, 200),
      );
    }
    res.json({
      changed: true,
      user: fresh,
      token: signToken({ ...fresh, token_version: freshRows[0].token_version }),
      message: 'Password updated. Older sessions have been signed out.',
    });
  }),
);

app.patch(
  '/api/users/me',
  authenticate,
  limiters.profile,
  validateBody(schemas.profileUpdateSchema),
  asyncHandler(async (req, res) => {
    const updates = req.body;
    let outcome;

    try {
      outcome = await withTransaction(async (conn) => {
        const [rows] = await conn.query('SELECT * FROM users WHERE id = ? FOR UPDATE', [
          req.user.id,
        ]);
        if (!rows.length) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');
        const current = rows[0];
        if (!current.is_active) {
          throw new ApiError(401, 'User no longer active.', 'USER_INACTIVE');
        }

        const next = {
          name: updates.name ?? current.name,
          email: updates.email ?? current.email,
          phone: updates.phone ?? current.phone,
          ageGroup: updates.ageGroup === undefined ? current.age_group : updates.ageGroup,
          preferredLanguage: updates.preferredLanguage ?? current.preferred_language,
        };

        const changed = [];
        if (String(next.name).trim() !== String(current.name).trim()) changed.push('name');
        if (
          String(next.email || '').toLowerCase() !== String(current.email || '').toLowerCase()
        ) {
          changed.push('email');
        }
        if (String(next.phone).trim() !== String(current.phone).trim()) changed.push('phone');
        if ((next.ageGroup || null) !== (current.age_group || null)) changed.push('ageGroup');
        if (next.preferredLanguage !== current.preferred_language) changed.push('preferredLanguage');

        if (!changed.length) return { user: safeUser(current), changed };

        const contactChange = changed.includes('email') || changed.includes('phone');
        if (contactChange) {
          if (!updates.currentPassword) {
            throw new ApiError(
              400,
              'Confirm your current password to change your email or phone.',
              'PASSWORD_REQUIRED',
            );
          }
          const matches = await bcrypt.compare(updates.currentPassword, current.password_hash);
          if (!matches) {
            throw new ApiError(401, 'Current password is incorrect.', 'INVALID_PASSWORD');
          }
        }

        if (changed.includes('email')) {
          const [dupe] = await conn.query(
            'SELECT id FROM users WHERE email = ? AND id <> ? LIMIT 1',
            [next.email, current.id],
          );
          if (dupe.length) {
            throw new ApiError(
              409,
              'That email is already registered to another account.',
              'EMAIL_IN_USE',
            );
          }
        }
        if (changed.includes('phone')) {
          const [dupe] = await conn.query(
            'SELECT id FROM users WHERE phone = ? AND id <> ? LIMIT 1',
            [next.phone, current.id],
          );
          if (dupe.length) {
            throw new ApiError(
              409,
              'That phone number is already registered to another account.',
              'PHONE_IN_USE',
            );
          }
        }

        await conn.query(
          `UPDATE users
           SET name = ?, email = ?, phone = ?, age_group = ?, preferred_language = ?
           WHERE id = ?`,
          [
            String(next.name).trim(),
            next.email,
            String(next.phone).trim(),
            next.ageGroup,
            next.preferredLanguage,
            current.id,
          ],
        );
        const [fresh] = await conn.query('SELECT * FROM users WHERE id = ?', [current.id]);
        return { user: safeUser(fresh[0]), changed };
      });
    } catch (error) {
      // The unique index is the final arbiter if two requests race past the
      // pre-check above.
      if (error.code === 'ER_DUP_ENTRY') {
        throw new ApiError(
          409,
          'That email or phone is already registered to another account.',
          'CONTACT_IN_USE',
        );
      }
      throw error;
    }

    if (outcome.changed.length) {
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'UPDATE_PROFILE',
        targetType: 'user',
        targetId: req.user.id,
        // Field names only: the audit trail must never become a second copy
        // of the personal data that erasure is meant to remove.
        after: { changed: outcome.changed },
      });
      if (outcome.changed.includes('email') || outcome.changed.includes('phone')) {
        try {
          publishNotifications(
            await contactUpdateNotifications(pool, outcome.user, outcome.changed),
          );
        } catch (notifyError) {
          console.warn(
            '[contact update notify]',
            String(notifyError.message || notifyError).slice(0, 200),
          );
        }
      }
    }

    res.json({
      user: outcome.user,
      changed: outcome.changed,
      message: outcome.changed.length ? 'Account updated.' : 'Nothing changed.',
    });
  }),
);

/* ---------------------------------------------------------------------------
 * PUBLIC CAMP READ APIs
 * ------------------------------------------------------------------------- */

app.get(
  '/api/camps',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const paging = parsePagination(req.query);
    if (!paging) {
      throw new ApiError(
        400,
        'page must be ≥ 1 and pageSize between 1 and 100.',
        'INVALID_PAGINATION',
      );
    }
    // DRAFT camps are internal until an organiser publishes them. Only the
    // authenticated management workspace may ask for that scope.
    const manageScope = String(req.query.scope || '').toLowerCase() === 'manage';
    if (manageScope && (!req.user || !['ORGANIZER', 'ADMIN'].includes(req.user.role))) {
      throw new ApiError(403, 'You cannot view unpublished camps.', 'MANAGE_SCOPE_FORBIDDEN');
    }
    const filters = schemas.campFilterSchema.safeParse(req.query);
    if (!filters.success) {
      throw new ApiError(400, 'Invalid camp filters.', 'VALIDATION_FAILED', {
        issues: issuesOf(filters.error),
      });
    }
    const f = filters.data;
    const clauses = [
      manageScope
        ? `c.status IN ('DRAFT','PUBLISHED','COMPLETED')`
        : `c.status IN ('PUBLISHED','COMPLETED')`,
    ];
    const params = [];
    if (f.q) {
      clauses.push('(c.title LIKE ? OR c.venue LIKE ? OR c.address LIKE ? OR c.city LIKE ?)');
      const term = `%${f.q}%`;
      params.push(term, term, term, term);
    }
    if (f.type !== 'ALL') {
      clauses.push('c.camp_type = ?');
      params.push(f.type);
    }
    if (f.from) {
      clauses.push('c.camp_date >= ?');
      params.push(f.from);
    }
    if (f.to) {
      clauses.push('c.camp_date <= ?');
      params.push(f.to);
    }
    if (['true', '1'].includes(f.openOnly)) {
      clauses.push(`(SELECT COALESCE(SUM(s.capacity - s.booked_count), 0) FROM slots s WHERE s.camp_id = c.id) > 0`);
    }
    const options = { where: clauses.join(' AND '), params };
    if (f.sort === 'spots') {
      options.orderBy = '(SELECT COALESCE(SUM(s2.capacity - s2.booked_count), 0) FROM slots s2 WHERE s2.camp_id = c.id) DESC, c.camp_date ASC, c.id ASC';
    }
    if (paging.requested) {
      options.limit = paging.limit;
      options.offset = paging.offset;
    }
    const { camps, total } = await loadCampCollection(options);
    res.json({ camps, pagination: buildPagination(total, paging), scope: manageScope ? 'manage' : 'public' });
  }),
);

// Management workspaces must only offer camps the signed-in organiser can
// actually change. The public list above is intentionally unfiltered, so
// auto-selecting its first row produced 403s on every scoped child request.
app.get(
  '/api/camps/manageable',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const scope = `c.status IN ('DRAFT','PUBLISHED','COMPLETED')`;
    const options = req.user.role === 'ADMIN'
      ? { where: scope }
      : {
        where: `${scope} AND (c.created_by = ? OR EXISTS (
            SELECT 1 FROM staff_assignments sa WHERE sa.camp_id = c.id AND sa.user_id = ?
          ))`,
        params: [req.user.id, req.user.id],
      };
    const { camps } = await loadCampCollection(options);
    res.json({ camps, scope: 'manage' });
  }),
);

app.get(
  '/api/camps/:id',
  asyncHandler(async (req, res) => {
    const camp = await loadCampBundle(Number(req.params.id));
    res.json({ camp });
  }),
);

app.get(
  '/api/camps/:id/slots',
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT s.*,
        (SELECT COUNT(*) FROM waitlist w WHERE w.slot_id = s.id AND w.status = 'WAITING') AS waiting_count
       FROM slots s WHERE s.camp_id = ? ORDER BY s.slot_index`,
      [req.params.id],
    );
    res.json({ slots: rows.map(publicSlot) });
  }),
);

// Public TV board by design: only opaque token numbers are broadcast, never
// patient names or contact details. Mutating queue operations remain staff-only.
app.get(
  '/api/queue/:campId',
  asyncHandler(async (req, res) => {
    res.json({ queue: await getQueueSnapshot(req.params.campId) });
  }),
);

/* ---------------------------------------------------------------------------
 * CAMP CREATION + DETERMINISTIC SLOT GENERATION
 * ------------------------------------------------------------------------- */

app.post(
  '/api/camps',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.campCreateSchema),
  asyncHandler(async (req, res) => {
    const {
      title,
      descriptionEn = '',
      descriptionKn = '',
      venue,
      address,
      city = 'Bengaluru',
      latitude = null,
      longitude = null,
      campDate,
      startTime,
      endTime,
      slotDurationMins,
      totalCapacity,
      physicalCapacity,
      status = 'PUBLISHED',
      campType = 'GENERAL',
      serviceChecklist = [],
      avgServiceTimeMins = 12,
      checklist = [],
    } = req.body || {};

    if (!title || !venue || !address || !campDate || !startTime || !endTime) {
      throw new ApiError(
        400,
        'title, venue, address, campDate, startTime and endTime are required.',
        'VALIDATION',
      );
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(campDate))) {
      throw new ApiError(400, 'campDate must be YYYY-MM-DD.', 'INVALID_DATE');
    }
    if (!['DRAFT', 'PUBLISHED'].includes(String(status))) {
      throw new ApiError(400, 'New camp status must be DRAFT or PUBLISHED.', 'INVALID_STATUS');
    }

    const plan = buildSlotPlan(startTime, endTime, slotDurationMins, totalCapacity);
    const physical = Number(physicalCapacity || totalCapacity);
    const settings = await loadOrgSettings();
    const needsApproval = settings.requireCampApproval && req.user.role !== 'ADMIN';
    const effectiveStatus = needsApproval ? 'DRAFT' : status;
    const approvalStatus = needsApproval ? 'PENDING' : 'APPROVED';
    const services = serviceChecklist.length
      ? serviceChecklist
      : SERVICES_BY_TYPE[campType] || SERVICES_BY_TYPE.GENERAL;
    const checklistItems = checklist.length ? checklist : DEFAULT_CHECKLIST;

    const result = await withTransaction(async (conn) => {
      const [campInsert] = await conn.query(
        `INSERT INTO camps
          (title, description_en, description_kn, venue, address, city, latitude, longitude,
           camp_date, start_time, end_time, slot_duration_mins, total_capacity,
           physical_capacity, status, camp_type, service_checklist, avg_service_time_mins,
           approval_status, created_by, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          String(title).trim(),
          String(descriptionEn || ''),
          String(descriptionKn || ''),
          String(venue).trim(),
          String(address).trim(),
          String(city).trim(),
          latitude,
          longitude,
          campDate,
          startTime,
          endTime,
          Number(slotDurationMins),
          Number(totalCapacity),
          physical,
          effectiveStatus,
          campType,
          JSON.stringify(services),
          Number(avgServiceTimeMins),
          approvalStatus,
          req.user.id,
          !needsApproval && req.user.role === 'ADMIN' ? req.user.id : null,
          !needsApproval && req.user.role === 'ADMIN' ? new Date() : null,
        ],
      );

      const campId = campInsert.insertId;
      for (const slot of plan) {
        await conn.query(
          `INSERT INTO slots (camp_id, slot_index, start_time, end_time, capacity, booked_count)
           VALUES (?, ?, ?, ?, ?, 0)`,
          [campId, slot.slotIndex, slot.startTime, slot.endTime, slot.capacity],
        );
      }
      for (const item of checklistItems) {
        await conn.query('INSERT INTO camp_checklist (camp_id, item) VALUES (?, ?)', [campId, item]);
      }
      return campId;
    });

    const camp = await loadCampBundle(result);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CREATE_CAMP',
      targetType: 'camp',
      targetId: camp.id,
      before: null,
      after: { title: camp.title, campDate: camp.camp_date, status: camp.status, slotCount: plan.length },
    });
    emitBounded(io, 'camp:created', { campId: camp.id, camp });
    res.status(201).json({
      camp,
      slotPlan: plan,
      algorithm: {
        k: plan.length,
        formula: 'k = floor((T_end − T_start) / Δt); seats = floor(C_camp / k) + remainder distribution',
        capacityAllocated: plan.reduce((sum, slot) => sum + slot.capacity, 0),
      },
    });
  }),
);

app.post(
  '/api/camps/:id/generate-slots',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.generateSlotsSchema),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.id);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const {
      startTime,
      endTime,
      slotDurationMins,
      totalCapacity,
      physicalCapacity,
      force = false,
      destructive = false,
    } = req.body || {};

    const plan = buildSlotPlan(startTime, endTime, slotDurationMins, totalCapacity);

    let beforeCount = 0;
    let destructivePermitted = false;

    await withTransaction(async (conn) => {
      const [camps] = await conn.query('SELECT * FROM camps WHERE id = ? FOR UPDATE', [campId]);
      if (!camps.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');

      const [statusRows] = await conn.query(
        'SELECT status, COUNT(*) AS total FROM bookings WHERE camp_id = ? GROUP BY status',
        [campId],
      );
      const countOf = (status) =>
        Number(statusRows.find((row) => row.status === status)?.total || 0);
      const lockedIn =
        countOf('CONFIRMED') + countOf('CHECKED_IN') + countOf('COMPLETED');
      const anyBookings = lockedIn + countOf('CANCELLED');

      if (anyBookings > 0 && !force) {
        throw new ApiError(
          409,
          'Slots already contain bookings. Pass force=true only when intentionally rebuilding.',
          'SLOTS_IN_USE',
          { activeBookings: lockedIn, totalBookings: anyBookings },
        );
      }

      destructivePermitted =
        ALLOW_DESTRUCTIVE_SLOT_REBUILD && destructive === true && req.user.role === 'ADMIN';
      if (lockedIn > 0 && force && !destructivePermitted) {
        throw new ApiError(
          409,
          'Refusing to rebuild slots with confirmed/checked-in bookings. ' +
            'Requires ALLOW_DESTRUCTIVE_SLOT_REBUILD=true, destructive=true and an ADMIN caller.',
          'DESTRUCTIVE_REBUILD_BLOCKED',
          { confirmedBookings: lockedIn },
        );
      }

      const [existing] = await conn.query(
        'SELECT id, slot_index, booked_count FROM slots WHERE camp_id = ? ORDER BY slot_index, id FOR UPDATE',
        [campId],
      );
      beforeCount = existing.length;
      const reuseCount = Math.min(existing.length, plan.length);

      for (let i = 0; i < reuseCount; i += 1) {
        if (Number(existing[i].booked_count) > plan[i].capacity) {
          throw new ApiError(
            409,
            'The new slot capacity is smaller than the bookings already on that slot.',
            'SLOT_CAPACITY_TOO_SMALL',
            { slotId: existing[i].id, bookedCount: Number(existing[i].booked_count) },
          );
        }
      }

      // Rebuild IN PLACE: bookings keep their slot_id and follow the new times.
      // Temporary high indexes avoid transient UNIQUE(camp_id, slot_index) clashes.
      if (existing.length) {
        await conn.query('UPDATE slots SET slot_index = id + 30000 WHERE camp_id = ?', [campId]);
      }
      for (let i = 0; i < reuseCount; i += 1) {
        const slot = plan[i];
        await conn.query(
          `UPDATE slots SET slot_index = ?, start_time = ?, end_time = ?, capacity = ?, booked_count = ?
           WHERE id = ?`,
          [
            slot.slotIndex,
            slot.startTime,
            slot.endTime,
            slot.capacity,
            Number(existing[i].booked_count),
            existing[i].id,
          ],
        );
      }
      for (let i = reuseCount; i < plan.length; i += 1) {
        const slot = plan[i];
        await conn.query(
          `INSERT INTO slots (camp_id, slot_index, start_time, end_time, capacity, booked_count)
           VALUES (?, ?, ?, ?, ?, 0)`,
          [campId, slot.slotIndex, slot.startTime, slot.endTime, slot.capacity],
        );
      }

      // Extra slots can only be removed when nothing references them; otherwise
      // park them at full capacity so no new bookings can land on old times.
      for (const extra of existing.slice(plan.length)) {
        const [[refs]] = await conn.query(
          `SELECT (SELECT COUNT(*) FROM bookings WHERE slot_id = ?) AS bookings,
                  (SELECT COUNT(*) FROM waitlist WHERE slot_id = ?) AS waiting`,
          [extra.id, extra.id],
        );
        if (!Number(refs.bookings) && !Number(refs.waiting)) {
          await conn.query('DELETE FROM slots WHERE id = ?', [extra.id]);
        } else {
          const full = Math.max(1, Number(extra.booked_count));
          await conn.query('UPDATE slots SET capacity = ?, booked_count = ? WHERE id = ?', [
            full,
            full,
            extra.id,
          ]);
        }
      }

      await conn.query(
        `UPDATE camps SET start_time = ?, end_time = ?, slot_duration_mins = ?,
          total_capacity = ?, physical_capacity = ? WHERE id = ?`,
        [
          startTime,
          endTime,
          Number(slotDurationMins),
          Number(totalCapacity),
          Number(physicalCapacity || totalCapacity),
          campId,
        ],
      );
    });

    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'GENERATE_SLOTS',
      targetType: 'camp',
      targetId: campId,
      before: { slotCount: beforeCount, force },
      after: { slotCount: plan.length, destructive: destructivePermitted },
    });
    const camp = await loadCampBundle(campId);
    emitBounded(io, 'slots:generated', { campId, camp, slotPlan: plan });
    res.status(201).json({ camp, slotPlan: plan });
  }),
);

app.patch(
  '/api/camps/:id/status',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.campStatusSchema),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.id);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const status = String(req.body?.status || '').toUpperCase();
    if (!['DRAFT', 'PUBLISHED', 'COMPLETED', 'CANCELLED'].includes(status)) {
      throw new ApiError(400, 'Invalid camp status.', 'INVALID_STATUS');
    }
    const [beforeRows] = await pool.query(
      'SELECT status, approval_status FROM camps WHERE id = ?',
      [req.params.id],
    );
    if (!beforeRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const previousStatus = beforeRows[0].status;
    if (status === 'PUBLISHED' && req.user.role !== 'ADMIN') {
      const settings = await loadOrgSettings();
      if (settings.requireCampApproval && beforeRows[0].approval_status !== 'APPROVED') {
        throw new ApiError(403, 'This camp needs administrator approval before publishing.', 'CAMP_APPROVAL_REQUIRED');
      }
    }
    const [result] = await pool.query('UPDATE camps SET status = ? WHERE id = ?', [
      status,
      req.params.id,
    ]);
    if (!result.affectedRows) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const camp = await loadCampBundle(Number(req.params.id));
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CHANGE_CAMP_STATUS',
      targetType: 'camp',
      targetId: camp.id,
      before: { status: previousStatus },
      after: { status },
    });
    emitBounded(io, 'camp:updated', { campId: camp.id, status });
    res.json({ camp });
  }),
);

/* Update descriptive camp fields. Schedule/capacity changes go through
   /generate-slots because they invalidate existing slot rows. */
app.patch(
  '/api/camps/:id',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.campUpdateSchema),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.id);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const fields = req.body;
    const columns = {
      title: 'title',
      descriptionEn: 'description_en',
      descriptionKn: 'description_kn',
      venue: 'venue',
      address: 'address',
      city: 'city',
      latitude: 'latitude',
      longitude: 'longitude',
    };
    const [beforeRows] = await pool.query(
      'SELECT title, description_en, description_kn, venue, address, city, latitude, longitude FROM camps WHERE id = ?',
      [campId],
    );
    if (!beforeRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const before = beforeRows[0];
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(columns)) {
      if (fields[key] !== undefined) {
        sets.push(`${column} = ?`);
        values.push(fields[key]);
      }
    }
    values.push(campId);
    const [result] = await pool.query(
      `UPDATE camps SET ${sets.join(', ')} WHERE id = ?`,
      values,
    );
    if (!result.affectedRows) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const camp = await loadCampBundle(campId);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'UPDATE_CAMP',
      targetType: 'camp',
      targetId: campId,
      before,
      after: {
        title: camp.title,
        descriptionEn: camp.descriptionEn,
        descriptionKn: camp.descriptionKn,
        venue: camp.venue,
        address: camp.address,
        city: camp.city,
      },
    });
    emitBounded(io, 'camp:updated', { campId, camp });
    res.json({ camp });
  }),
);

/* Delete is only allowed for a camp with no booking history. Once a camp has
   bookings it is an audit record: cancel it instead of erasing it. */
app.delete(
  '/api/camps/:id',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.id);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const [[{ total }]] = await pool.query(
      'SELECT COUNT(*) AS total FROM bookings WHERE camp_id = ?',
      [campId],
    );
    if (Number(total) > 0) {
      throw new ApiError(
        409,
        'This camp has booking history. Cancel it instead of deleting it.',
        'CAMP_HAS_BOOKINGS',
        { bookings: Number(total) },
      );
    }
    const [beforeRows] = await pool.query('SELECT title, camp_date, status FROM camps WHERE id = ?', [campId]);
    if (!beforeRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const [result] = await pool.query('DELETE FROM camps WHERE id = ?', [campId]);
    if (!result.affectedRows) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'DELETE_CAMP',
      targetType: 'camp',
      targetId: campId,
      before: beforeRows[0],
      after: null,
    });
    emitBounded(io, 'camp:deleted', { campId });
    res.json({ deleted: true, campId });
  }),
);

/* ---------------------------------------------------------------------------
 * PESSIMISTIC BOOKING — THE FOR UPDATE MUTEX
 * ------------------------------------------------------------------------- */

app.post(
  '/api/slots/:slotId/book',
  authenticate,
  requireRole('PATIENT'),
  limiters.booking,
  validateBody(schemas.bookingSchema),
  asyncHandler(async (req, res) => {
    const slotId = Number(req.params.slotId);
    const travelMode = req.body?.travelMode || null;
    const pledge = Boolean(req.body?.pledge);
    const familyMemberId = req.body?.familyMemberId || null;
    const prescreening = req.body?.prescreening || null;
    const settings = await loadOrgSettings();
    const holdMinutes = settings.bookingHoldMinutes;
    if (
      travelMode &&
      !['WALK', 'AUTO_BUS', 'TWO_WHEELER', 'WITH_FAMILY'].includes(travelMode)
    ) {
      throw new ApiError(400, 'Invalid travel mode.', 'INVALID_TRAVEL_MODE');
    }

    const outcome = await withTransaction(async (conn) => {
      // STEP 1: Acquire exclusive X-lock on the slot row. Concurrent transactions
      // for the same slot block here until this transaction commits or rolls back.
      const [slotRows] = await conn.query(
        `SELECT id, camp_id, slot_index, start_time, end_time, capacity, booked_count
         FROM slots WHERE id = ? FOR UPDATE`,
        [slotId],
      );
      if (!slotRows.length) throw new ApiError(404, 'Slot not found.', 'SLOT_NOT_FOUND');
      const slot = slotRows[0];

      const [campRows] = await conn.query(
        'SELECT id, title, venue, address, city, latitude, longitude, camp_date, status FROM camps WHERE id = ?',
        [slot.camp_id],
      );
      if (!campRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
      const camp = campRows[0];
      if (camp.status !== 'PUBLISHED') {
        throw new ApiError(409, 'This camp is not accepting bookings.', 'CAMP_NOT_OPEN');
      }

      const [userRows] = await conn.query(
        'SELECT id, name, phone, email FROM users WHERE id = ? AND is_active = 1',
        [req.user.id],
      );
      if (!userRows.length) throw new ApiError(401, 'Patient account inactive.', 'USER_INACTIVE');
      const patient = userRows[0];

      if (familyMemberId) {
        const [memberRows] = await conn.query(
          'SELECT id FROM family_members WHERE id = ? AND patient_id = ? LIMIT 1',
          [familyMemberId, patient.id],
        );
        if (!memberRows.length) {
          throw new ApiError(403, 'That family member does not belong to your account.', 'FAMILY_MEMBER_FORBIDDEN');
        }
      }

      const [existingRows] = await conn.query(
        `SELECT * FROM bookings WHERE slot_id = ? AND patient_id = ? FOR UPDATE`,
        [slotId, patient.id],
      );

      if (
        existingRows.length &&
        ACTIVE_BOOKING_STATUSES.includes(existingRows[0].status)
      ) {
        return {
          kind: 'duplicate',
          booking: existingRows[0],
          camp,
          slot,
          message: 'You already hold a booking for this slot.',
        };
      }

      // One active booking per camp. The generated-column unique index is the
      // hard guarantee; this read gives the patient a precise error message.
      const [campActive] = await conn.query(
        `SELECT id, slot_id FROM bookings
         WHERE patient_id = ? AND camp_id = ?
           AND status IN (${ACTIVE_BOOKING_STATUSES.map(() => '?').join(',')})
         FOR UPDATE`,
        [patient.id, camp.id, ...ACTIVE_BOOKING_STATUSES],
      );
      if (campActive.length) {
        return {
          kind: 'camp_duplicate',
          booking: campActive[0],
          camp,
          slot,
          message: 'You already have an active booking at this camp. Reschedule it instead.',
        };
      }

      // STEP 2: Deterministic full-slot branch → FIFO waitlist.
      if (Number(slot.booked_count) >= Number(slot.capacity)) {
        const [waitingRows] = await conn.query(
          `SELECT id, position FROM waitlist
           WHERE slot_id = ? AND status = 'WAITING'
           ORDER BY created_at ASC, id ASC FOR UPDATE`,
          [slotId],
        );
        const alreadyWaiting = await conn.query(
          `SELECT * FROM waitlist WHERE slot_id = ? AND patient_id = ? AND status = 'WAITING' LIMIT 1`,
          [slotId, patient.id],
        );
        let waitRow = alreadyWaiting[0][0] || null;
        if (!waitRow) {
          const position = waitingRows.length + 1;
          const [waitInsert] = await conn.query(
            `INSERT INTO waitlist (slot_id, camp_id, patient_id, position, status)
             VALUES (?, ?, ?, ?, 'WAITING')`,
            [slotId, camp.id, patient.id, position],
          );
          waitRow = { id: waitInsert.insertId, position, status: 'WAITING' };
        }

        const details = {
          patientName: patient.name,
          campTitle: camp.title,
          campDate: camp.camp_date,
          startTime: slot.start_time,
          endTime: slot.end_time,
          venue: camp.venue,
          address: camp.address,
          city: camp.city,
          mapsUrl: buildMapsUrl(camp),
          waitlistPosition: waitRow.position,
        };
        const built = buildMessages('WAITLIST_JOINED', details);
        const payload = { ...details, slotId, position: waitRow.position };
        const sms = await insertNotification(conn, {
          bookingId: null,
          userId: patient.id,
          channel: 'SMS',
          type: 'WAITLIST_JOINED',
          recipient: patient.phone,
          message: built.sms,
          provider: providerFor('SMS'),
          status: 'PENDING',
          eventKey: `slot-${slotId}`,
          payload,
        });
        const emails = await emailNotifications(conn, {
          bookingId: null,
          userId: patient.id,
          channel: 'EMAIL',
          type: 'WAITLIST_JOINED',
          recipient: patient.email,
          subject: built.subject,
          message: built.text,
          provider: providerFor('EMAIL'),
          status: 'PENDING',
          eventKey: `slot-${slotId}`,
          payload,
        });

        return {
          kind: 'waitlisted',
          waitlist: {
            id: waitRow.id,
            slotId,
            campId: camp.id,
            position: waitRow.position,
            status: 'WAITING',
          },
          notifications: [sms, ...emails],
          slot,
          camp,
        };
      }

      // STEP 3: Seat is available while holding the lock → reserve it as HELD.
      // Reminders and the confirmation notification are deliberately deferred
      // until POST /api/bookings/:id/confirm.
      const [seatUpdate] = await conn.query(
        `UPDATE slots SET booked_count = booked_count + 1
         WHERE id = ? AND booked_count < capacity`,
        [slotId],
      );
      if (seatUpdate.affectedRows !== 1) {
        // Defensive: should be unreachable while holding the X-lock.
        throw new ApiError(409, 'Seat changed unexpectedly. Please retry.', 'SEAT_RACE_RETRY');
      }

      const booking = await createHoldBooking(conn, {
        slot,
        camp,
        patient,
        travelMode,
        pledge,
        minutes: holdMinutes,
        existing: existingRows[0] || null,
        familyMemberId,
      });

      if (prescreening) {
        await conn.query(
          `INSERT INTO prescreening
             (booking_id, age_group, conditions, mobility_needs, preferred_language,
              emergency_contact_name, emergency_contact_phone)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             age_group = VALUES(age_group), conditions = VALUES(conditions),
             mobility_needs = VALUES(mobility_needs), preferred_language = VALUES(preferred_language),
             emergency_contact_name = VALUES(emergency_contact_name),
             emergency_contact_phone = VALUES(emergency_contact_phone)`,
          [
            booking.id,
            prescreening.ageGroup,
            JSON.stringify(prescreening.conditions),
            prescreening.mobilityNeeds ? 1 : 0,
            prescreening.preferredLanguage,
            prescreening.emergencyContactName,
            prescreening.emergencyContactPhone,
          ],
        );
      }

      await conn.query(
        `UPDATE waitlist SET status = 'CANCELLED'
         WHERE slot_id = ? AND patient_id = ? AND status = 'WAITING'`,
        [slotId, patient.id],
      );

      return {
        kind: 'held',
        booking,
        slot: { ...slot, booked_count: Number(slot.booked_count) + 1 },
        camp,
        patient,
        notifications: [],
        audit: auditEvent(
          'CREATE_HOLD',
          'booking',
          booking.id,
          existingRows.length ? { status: existingRows[0].status } : null,
          {
            status: 'HELD',
            holdExpiresAt: toIso(booking.hold_expires_at),
            familyMemberId,
            prescreened: Boolean(prescreening),
          },
        ),
      };
    });

    if (outcome.kind === 'duplicate') {
      throw new ApiError(409, outcome.message, 'DUPLICATE_BOOKING', {
        booking: publicBooking(withBookingContext(outcome.booking, outcome.camp, outcome.slot)),
      });
    }

    if (outcome.kind === 'camp_duplicate') {
      throw new ApiError(409, outcome.message, 'ALREADY_BOOKED_IN_CAMP', {
        booking: publicBooking(withBookingContext(outcome.booking, outcome.camp, outcome.slot)),
      });
    }

    publishNotifications(outcome.notifications || []);
    if (outcome.audit) await auditLog({ actorId: req.user.id, actorName: req.user.name, ...outcome.audit });
    emitBounded(io, 'slot:updated', {
      slotId,
      bookedCount: outcome.kind === 'waitlisted' ? Number(outcome.slot.booked_count) : undefined,
      action: outcome.kind,
    });

    if (outcome.kind === 'waitlisted') {
      emitBounded(io, 'waitlist:joined', {
        slotId,
        position: outcome.waitlist.position,
        waitlist: outcome.waitlist,
        at: new Date().toISOString(),
      });
      return res.status(202).json({
        status: 'WAITLISTED',
        message: `Slot full. You are #${outcome.waitlist.position} in the FIFO waitlist.`,
        waitlist: outcome.waitlist,
      });
    }

    const payload = publicBooking(withBookingContext(outcome.booking, outcome.camp, outcome.slot));
    emitBounded(io, 'booking:held', { booking: safeSocketBooking(outcome.booking), at: new Date().toISOString() });
    return res.status(201).json({
      status: 'HELD',
      message: `Seat reserved for ${holdMinutes} minutes. Confirm before ${payload.holdExpiresAt} to finalise it.`,
      holdExpiresAt: payload.holdExpiresAt,
      booking: payload,
    });
  }),
);

/**
 * Confirm a HELD reservation atomically. The slot row is locked again so an
 * expiry sweep cannot free the same seat between the expiry check and commit.
 */
app.post(
  '/api/bookings/:id/confirm',
  authenticate,
  limiters.booking,
  asyncHandler(async (req, res) => {
    const bookingId = Number(req.params.id);

    const outcome = await withTransaction(async (conn) => {
      const [rows] = await conn.query(
        `SELECT b.*, s.capacity, s.booked_count, s.start_time, s.end_time,
                c.title, c.title AS camp_title, c.venue, c.address, c.city,
                c.latitude, c.longitude, c.camp_date, c.status AS camp_status,
                p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email
         FROM bookings b
         JOIN slots s ON s.id = b.slot_id
         JOIN camps c ON c.id = b.camp_id
         JOIN users p ON p.id = b.patient_id
         WHERE b.id = ? FOR UPDATE`,
        [bookingId],
      );
      if (!rows.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
      const booking = rows[0];

      if (req.user.role === 'PATIENT' && booking.patient_id !== req.user.id) {
        throw new ApiError(403, 'You cannot confirm this booking.', 'CONFIRM_FORBIDDEN');
      }
      if (!['PATIENT', 'ADMIN', 'ORGANIZER'].includes(req.user.role)) {
        throw new ApiError(403, 'You cannot confirm this booking.', 'CONFIRM_FORBIDDEN');
      }

      if (booking.status === 'CONFIRMED') {
        return { kind: 'already_confirmed', booking };
      }
      if (booking.status !== 'HELD') {
        throw new ApiError(409, 'Only a held booking can be confirmed.', 'NOT_HELD', {
          status: booking.status,
        });
      }

      const [[clock]] = await conn.query('SELECT NOW() AS now, hold_expires_at FROM bookings WHERE id = ?', [bookingId]);
      if (!clock.hold_expires_at || new Date(clock.hold_expires_at).getTime() <= new Date(clock.now).getTime()) {
        const released = await releaseReservedSeat(conn, booking, {
          finalStatus: 'EXPIRED',
          reason: 'hold_expired',
        });
        return { kind: 'expired', released };
      }
      if (booking.camp_status !== 'PUBLISHED') {
        throw new ApiError(409, 'This camp is not accepting bookings.', 'CAMP_NOT_OPEN');
      }

      const patient = {
        id: booking.patient_id,
        name: booking.patient_name,
        phone: booking.patient_phone,
        email: booking.patient_email,
      };
      const confirmed = await confirmHeldBooking(conn, booking, {
        slot: { ...rows[0], id: booking.slot_id },
        camp: { ...rows[0], id: booking.camp_id },
        patient,
      });
      return { kind: 'confirmed', ...confirmed };
    });

    if (outcome.kind === 'expired') {
      await writeAuditEvents(outcome.released.audits, req.user);
      publishNotifications(outcome.released.notifications);
      emitBounded(io, 'slot:updated', { slotId: outcome.released.slotId, action: 'hold_expired' });
      if (outcome.released.promoted) {
        emitBounded(io, 'waitlist:promoted', {
          slotId: outcome.released.slotId,
          booking: safeSocketBooking(outcome.released.promoted.booking),
          at: new Date().toISOString(),
        });
      }
      throw new ApiError(409, 'Your seat hold expired and the seat was released.', 'HOLD_EXPIRED', {
        booking: publicBooking(outcome.released.releasedBooking),
      });
    }

    if (outcome.kind === 'already_confirmed') {
      return res.json({
        status: 'CONFIRMED',
        message: 'This booking was already confirmed.',
        booking: publicBooking(outcome.booking),
      });
    }

    await auditLog({ actorId: req.user.id, actorName: req.user.name, ...outcome.audit });
    publishNotifications(outcome.notifications);
    emitBounded(io, 'booking:confirmed', {
      booking: safeSocketBooking(outcome.booking),
      at: new Date().toISOString(),
    });
    return res.json({
      status: 'CONFIRMED',
      message: 'Seat confirmed. Queued reminders are now scheduled.',
      booking: publicBooking(outcome.booking),
    });
  }),
);

/* ---------------------------------------------------------------------------
 * ATOMIC CANCELLATION + FIFO WAITLIST PROMOTION
 * ------------------------------------------------------------------------- */

app.patch(
  '/api/bookings/:id/cancel',
  authenticate,
  asyncHandler(async (req, res) => {
    const bookingId = Number(req.params.id);

    const outcome = await withTransaction(async (conn) => {
      const [rows] = await conn.query(
        `SELECT b.*, s.capacity, s.booked_count, s.start_time, s.end_time,
                c.title, c.title AS camp_title, c.venue, c.address, c.city,
                c.latitude, c.longitude, c.camp_date,
                p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email
         FROM bookings b
         JOIN slots s ON s.id = b.slot_id
         JOIN camps c ON c.id = b.camp_id
         JOIN users p ON p.id = b.patient_id
         WHERE b.id = ? FOR UPDATE`,
        [bookingId],
      );
      if (!rows.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
      const booking = rows[0];

      if (
        !['PATIENT', 'ADMIN', 'ORGANIZER'].includes(req.user.role) ||
        (req.user.role === 'PATIENT' && booking.patient_id !== req.user.id)
      ) {
        throw new ApiError(403, 'You cannot cancel this booking.', 'CANCEL_FORBIDDEN');
      }
      if (booking.status === 'HELD') {
        const released = await releaseReservedSeat(conn, booking, {
          finalStatus: 'CANCELLED',
          reason: 'patient_cancelled',
        });
        return {
          ...released,
          cancelledBooking: released.releasedBooking,
          promotedBooking: released.promoted?.booking || null,
          promotedPatient: publicPromotedPatient(released.promoted?.patient),
          autoPromoted: Boolean(released.promoted),
        };
      }
      if (!['CONFIRMED', 'CHECKED_IN'].includes(booking.status)) {
        throw new ApiError(409, 'Only an active booking can be released.', 'NOT_ACTIVE');
      }

      const beforeStatus = booking.status;
      const [cancelled] = await conn.query(
        `UPDATE bookings SET status = 'CANCELLED', cancelled_at = NOW()
         WHERE id = ? AND status IN ('CONFIRMED','CHECKED_IN')`,
        [bookingId],
      );
      if (cancelled.affectedRows !== 1) {
        throw new ApiError(409, 'This booking is no longer active.', 'NOT_ACTIVE', {
          status: booking.status,
        });
      }
      await remindersEngine.cancelForBooking(conn, bookingId);
      await decrementBookedCount(conn, booking.slot_id);

      const promoted = await promoteNextWaiter(conn, {
        slotId: booking.slot_id,
        campId: booking.camp_id,
        source: 'cancellation',
      });
      const notifications = [];

      const details = bookingMessageDetails({
        booking,
        patient: { name: booking.patient_name },
        camp: booking,
        slot: booking,
      });
      const built = buildMessages('CANCELLATION', details);
      const payload = {
        ...details,
        autoPromoted: Boolean(promoted),
        eventKey: 'cancelled',
      };
      notifications.push(
        await insertNotification(conn, {
          bookingId: booking.id,
          userId: booking.patient_id,
          channel: 'SMS',
          type: 'CANCELLATION',
          recipient: booking.patient_phone,
          message: built.sms,
          provider: providerFor('SMS'),
          status: 'PENDING',
          eventKey: 'cancelled',
          payload,
        }),
        ...(await emailNotifications(conn, {
          bookingId: booking.id,
          userId: booking.patient_id,
          channel: 'EMAIL',
          type: 'CANCELLATION',
          recipient: booking.patient_email,
          subject: built.subject,
          message: built.text,
          provider: providerFor('EMAIL'),
          status: 'PENDING',
          eventKey: 'cancelled',
          payload,
        })),
      );
      if (promoted) notifications.push(...promoted.notifications);

      return {
        cancelledBooking: { ...booking, status: 'CANCELLED' },
        promotedBooking: promoted?.booking || null,
        promotedPatient: publicPromotedPatient(promoted?.patient),
        autoPromoted: Boolean(promoted),
        notifications,
        audits: [
          auditEvent(
            'CANCEL_BOOKING',
            'booking',
            bookingId,
            { status: beforeStatus },
            { status: 'CANCELLED', autoPromoted: Boolean(promoted) },
          ),
          ...(promoted ? [promoted.audit] : []),
        ],
        slotId: booking.slot_id,
        campId: booking.camp_id,
      };
    });
    await writeAuditEvents(outcome.audits, req.user);
    publishNotifications(outcome.notifications);
    emitBounded(io, 'slot:updated', {
      slotId: outcome.slotId,
      action: 'cancelled',
      autoPromoted: outcome.autoPromoted,
    });

    if (outcome.autoPromoted) {
      emitBounded(io, 'waitlist:promoted', {
        slotId: outcome.slotId,
        booking: safeSocketBooking(outcome.promotedBooking),
        at: new Date().toISOString(),
      });
    }

    res.json({
      status: 'CANCELLED',
      message: outcome.autoPromoted
        ? 'Seat released and the first waiting neighbour was atomically promoted.'
        : 'Seat released. No waitlisted patient was pending.',
      booking: publicBooking(outcome.cancelledBooking),
      autoPromoted: outcome.autoPromoted,
      promotedBooking: outcome.autoPromoted ? publicBooking(outcome.promotedBooking) : null,
      promotedPatient: outcome.autoPromoted ? publicPromotedPatient(outcome.promotedPatient) : null,
    });
  }),
);

app.patch(
  '/api/bookings/:id/reschedule',
  authenticate,
  validateBody(schemas.rescheduleSchema),
  asyncHandler(async (req, res) => {
    const bookingId = Number(req.params.id);
    const newSlotId = Number(req.body.slotId);

    const outcome = await withTransaction(async (conn) => {
      const [rows] = await conn.query(
        `SELECT b.*, c.title, c.venue, c.address, c.city, c.latitude, c.longitude,
                c.camp_date, c.status AS camp_status,
                p.name AS patient_name, p.phone AS patient_phone, p.email AS patient_email
         FROM bookings b
         JOIN camps c ON c.id = b.camp_id
         JOIN users p ON p.id = b.patient_id
         WHERE b.id = ? FOR UPDATE`,
        [bookingId],
      );
      if (!rows.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
      const booking = rows[0];

      // Patients may only move their own booking. Administrative staff may act;
      // clinical/volunteer roles have no reschedule authority.
      if (
        !['PATIENT', 'ADMIN', 'ORGANIZER'].includes(req.user.role) ||
        (req.user.role === 'PATIENT' && booking.patient_id !== req.user.id)
      ) {
        throw new ApiError(403, 'You cannot reschedule this booking.', 'RESCHEDULE_FORBIDDEN');
      }
      if (booking.camp_status !== 'PUBLISHED') {
        throw new ApiError(409, 'This camp is not accepting schedule changes.', 'CAMP_NOT_OPEN');
      }
      if (booking.status !== 'CONFIRMED') {
        throw new ApiError(409, 'Only a confirmed booking can be rescheduled.', 'NOT_ACTIVE');
      }
      if (Number(booking.slot_id) === newSlotId) {
        throw new ApiError(409, 'This booking is already on that slot.', 'SAME_SLOT');
      }

      // Lock both slot rows in ascending id order so two opposite reschedules
      // can never deadlock each other.
      const [slotRows] = await conn.query(
        `SELECT * FROM slots WHERE id IN (?) ORDER BY id ASC FOR UPDATE`,
        [[booking.slot_id, newSlotId]],
      );
      const target = slotRows.find((row) => Number(row.id) === newSlotId);
      if (!target) throw new ApiError(404, 'Target slot not found.', 'SLOT_NOT_FOUND');
      if (Number(target.camp_id) !== Number(booking.camp_id)) {
        throw new ApiError(400, 'A booking can only move within its own camp.', 'CROSS_CAMP_MOVE');
      }
      if (Number(target.booked_count) >= Number(target.capacity)) {
        throw new ApiError(409, 'That slot is full. Pick another slot or join its waitlist.', 'SLOT_FULL', {
          slot: publicSlot(target),
        });
      }

      await decrementBookedCount(conn, booking.slot_id);
      const [moved] = await conn.query(
        `UPDATE slots SET booked_count = booked_count + 1
         WHERE id = ? AND booked_count < capacity`,
        [newSlotId],
      );
      if (moved.affectedRows !== 1) {
        throw new ApiError(409, 'That slot filled while you were moving. Try again.', 'SEAT_RACE_RETRY');
      }

      await conn.query('UPDATE bookings SET slot_id = ?, booked_at = NOW() WHERE id = ?', [
        newSlotId,
        bookingId,
      ]);

      await remindersEngine.rescheduleForBooking(conn, {
        bookingId,
        campDate: booking.camp_date,
        startTime: target.start_time,
      });

      // A reschedule is a real event: the patient must receive the new time,
      // venue and navigation link over both channels.
      const details = bookingMessageDetails({
        booking,
        patient: { name: booking.patient_name },
        camp: booking,
        slot: target,
      });
      const built = buildMessages('RESCHEDULED', details);
      const eventKey = `reschedule-${newSlotId}-${Date.now()}`;
      const payload = {
        ...details,
        fromSlotId: Number(booking.slot_id),
        toSlotId: newSlotId,
        eventKey,
      };
      const notifications = [
        await insertNotification(conn, {
          bookingId,
          userId: booking.patient_id,
          channel: 'SMS',
          type: 'RESCHEDULED',
          recipient: booking.patient_phone,
          message: built.sms,
          provider: providerFor('SMS'),
          status: 'PENDING',
          eventKey,
          payload,
        }),
        ...(await emailNotifications(conn, {
          bookingId,
          userId: booking.patient_id,
          channel: 'EMAIL',
          type: 'RESCHEDULED',
          recipient: booking.patient_email,
          subject: built.subject,
          message: built.text,
          provider: providerFor('EMAIL'),
          status: 'PENDING',
          eventKey,
          payload,
        })),
      ];

      return {
        fromSlotId: Number(booking.slot_id),
        toSlot: target,
        campId: Number(booking.camp_id),
        notifications,
      };
    });

    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'RESCHEDULE_BOOKING',
      targetType: 'booking',
      targetId: bookingId,
      before: { slotId: outcome.fromSlotId },
      after: { slotId: Number(outcome.toSlot.id) },
    });
    emitBounded(io, 'slot:updated', { slotId: outcome.toSlot.id, action: 'rescheduled' });
    emitBounded(io, 'booking:rescheduled', {
      bookingId,
      fromSlotId: outcome.fromSlotId,
      toSlotId: Number(outcome.toSlot.id),
    });
    publishNotifications(outcome.notifications);

    res.json({
      status: 'RESCHEDULED',
      message: 'Booking moved. Reminders were re-queued for the new slot.',
      fromSlotId: outcome.fromSlotId,
      slot: publicSlot(outcome.toSlot),
      bookingId,
    });
  }),
);

app.get(
  '/api/bookings/me',
  authenticate,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT b.*, c.title AS camp_title, c.camp_date, c.venue, c.address,
              c.city, c.latitude, c.longitude,
              s.start_time, s.end_time, w.position AS waitlist_position,
              fm.name AS family_member_name, f.rating AS feedback_rating,
              f.comment AS feedback_comment, f.submitted_at AS feedback_submitted_at,
              EXISTS(SELECT 1 FROM prescreening p WHERE p.booking_id = b.id) AS prescreened
       FROM bookings b
       JOIN camps c ON c.id = b.camp_id
       JOIN slots s ON s.id = b.slot_id
       LEFT JOIN waitlist w ON w.slot_id = b.slot_id AND w.patient_id = b.patient_id AND w.status = 'WAITING'
       LEFT JOIN family_members fm ON fm.id = b.family_member_id
       LEFT JOIN feedback f ON f.booking_id = b.id
       WHERE b.patient_id = ?
       ORDER BY b.booked_at DESC`,
      [req.user.id],
    );
    res.json({ bookings: rows.map(publicBooking) });
  }),
);

app.get(
  '/api/bookings/:id',
  authenticate,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT b.*, c.title AS camp_title, c.camp_date, c.venue, c.address,
              c.city, c.latitude, c.longitude,
              s.start_time, s.end_time,
              fm.name AS family_member_name, f.rating AS feedback_rating,
              f.comment AS feedback_comment, f.submitted_at AS feedback_submitted_at,
              EXISTS(SELECT 1 FROM prescreening p WHERE p.booking_id = b.id) AS prescreened
       FROM bookings b
       JOIN camps c ON c.id = b.camp_id
       JOIN slots s ON s.id = b.slot_id
       LEFT JOIN family_members fm ON fm.id = b.family_member_id
       LEFT JOIN feedback f ON f.booking_id = b.id
       WHERE b.id = ?`,
      [req.params.id],
    );
    if (!rows.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
    if (req.user.role === 'PATIENT' && rows[0].patient_id !== req.user.id) {
      throw new ApiError(403, 'Not your booking.', 'BOOKING_FORBIDDEN');
    }
    res.json({
      booking: publicBooking(rows[0]),
      waitlistCount: 0,
      offlinePass: {
        note: 'Cache this payload for offline QR display. No medical data is present.',
        generatedAt: new Date().toISOString(),
      },
    });
  }),
);

/* ---------------------------------------------------------------------------
 * SHORT NAVIGATION LINK (used in SMS)
 * `/n/<token>` resolves the real camp and redirects to Google Maps. The token
 * is opaque and the destination is built only from database values, so this is
 * never an open redirect.
 * ------------------------------------------------------------------------- */

app.get(
  '/n/:token',
  asyncHandler(async (req, res) => {
    const token = extractTicketToken(req.params.token);
    if (!token) throw new ApiError(404, 'Navigation link not found.', 'NAV_NOT_FOUND');
    const [rows] = await pool.query(
      `SELECT c.venue, c.address, c.city, c.latitude, c.longitude
       FROM bookings b JOIN camps c ON c.id = b.camp_id
       WHERE b.qr_token = ? OR b.token_number = ?
       LIMIT 1`,
      [token, token],
    );
    if (!rows.length) throw new ApiError(404, 'Navigation link not found.', 'NAV_NOT_FOUND');
    const mapsUrl = buildMapsUrl(rows[0]);
    if (!mapsUrl) throw new ApiError(404, 'This camp has no navigation address.', 'NAV_UNAVAILABLE');
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, mapsUrl);
  }),
);

/* ---------------------------------------------------------------------------
 * QR CHECK-IN + LIVE QUEUE BROADCAST
 * ------------------------------------------------------------------------- */

app.post(
  '/api/checkin',
  authenticate,
  requireRole('DOCTOR', 'VOLUNTEER', 'ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    // The QR encodes a Google Maps URL with the opaque ticket token in its
    // fragment. A raw token and the legacy six-digit pass are still accepted.
    const token = extractTicketToken(req.body?.qrToken);
    if (!token) throw new ApiError(400, 'qrToken is required.', 'VALIDATION');

    const outcome = await withTransaction(async (conn) => {
      const [rows] = await conn.query(
        `SELECT b.*, s.start_time, s.end_time, c.title, c.title AS camp_title,
                c.venue, c.address, c.city, c.latitude, c.longitude, c.camp_date,
                p.name AS patient_name, p.phone, p.email
         FROM bookings b
         JOIN slots s ON s.id = b.slot_id
         JOIN camps c ON c.id = b.camp_id
         JOIN users p ON p.id = b.patient_id
         WHERE (b.qr_token = ? OR b.token_number = ?) FOR UPDATE`,
        [token, token],
      );
      if (!rows.length) throw new ApiError(404, 'QR token not recognised.', 'TOKEN_NOT_FOUND');
      const booking = rows[0];

      // Role alone is not enough: a doctor or volunteer may only scan passes at
      // camps where they are actually assigned. Organizers/admins manage all camps.
      if (!(await canJoinCampRoom(req.user, booking.camp_id, conn))) {
        throw new ApiError(403, 'You are not assigned to this camp.', 'CAMP_SCOPE_FORBIDDEN');
      }

      if (booking.status === 'CHECKED_IN') {
        return { alreadyCheckedIn: true, booking };
      }
      if (booking.status === 'CANCELLED') {
        throw new ApiError(409, 'This booking was cancelled.', 'BOOKING_CANCELLED');
      }
      if (booking.status === 'NO_SHOW') {
        throw new ApiError(409, 'This booking is marked NO_SHOW.', 'BOOKING_NO_SHOW');
      }
      // A QR pass is a claim only after confirmation. HELD/EXPIRED/COMPLETED and
      // any unknown status must never be silently promoted into the queue.
      if (booking.status !== 'CONFIRMED') {
        throw new ApiError(
          409,
          `A ${booking.status} booking cannot be checked in. Confirm the seat first.`,
          'INVALID_CHECKIN_STATUS',
          { status: booking.status },
        );
      }

      await conn.query(
        `UPDATE bookings SET status='CHECKED_IN', checked_in_at=NOW() WHERE id=?`,
        [booking.id],
      );
      await remindersEngine.cancelForBooking(conn, booking.id);
      return {
        alreadyCheckedIn: false,
        beforeStatus: booking.status,
        booking: { ...booking, status: 'CHECKED_IN', checked_in_at: new Date() },
      };
    });

    const queue = await emitQueueUpdate(outcome.booking.camp_id);
    const payload = {
      ...publicBooking(outcome.booking),
      patientName: outcome.booking.patient_name,
      campTitle: outcome.booking.camp_title || outcome.booking.title,
      venue: outcome.booking.venue,
      address: outcome.booking.address,
      startTime: outcome.booking.start_time,
      endTime: outcome.booking.end_time,
    };
    // Only the authenticated caller receives the full booking details. Global
    // and room broadcasts carry a PII-free token summary.
    const safeBooking = safeSocketBooking(outcome.booking);
    if (!outcome.alreadyCheckedIn) {
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'CHECK_IN',
        targetType: 'booking',
        targetId: outcome.booking.id,
        before: { status: outcome.beforeStatus || 'CONFIRMED' },
        after: { status: 'CHECKED_IN' },
      });
    }
    emitBounded(io, 'checkin:new', {
      booking: safeBooking,
      queue,
      alreadyCheckedIn: outcome.alreadyCheckedIn,
      at: new Date().toISOString(),
    });

    res.json({
      status: outcome.alreadyCheckedIn ? 'ALREADY_CHECKED_IN' : 'CHECKED_IN',
      message: outcome.alreadyCheckedIn
        ? 'Token was already checked in. Queue unchanged.'
        : `Token ${payload.tokenNumber} joined the live waiting room.`,
      booking: payload,
      queue,
      clinicChime: !outcome.alreadyCheckedIn,
    });
  }),
);

/* ---------------------------------------------------------------------------
 * ATTENDANCE — staff can correct a check-in or mark a no-show.
 * ------------------------------------------------------------------------- */

app.patch(
  '/api/bookings/:id/attendance',
  authenticate,
  requireRole('DOCTOR', 'VOLUNTEER', 'ORGANIZER', 'ADMIN'),
  validateBody(schemas.attendanceSchema),
  asyncHandler(async (req, res) => {
    const bookingId = Number(req.params.id);
    const next = req.body.status;

    const booking = await withTransaction(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM bookings WHERE id = ? FOR UPDATE',
        [bookingId],
      );
      if (!rows.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
      const row = rows[0];

      if (!(await canJoinCampRoom(req.user, row.camp_id, conn))) {
        throw new ApiError(403, 'You are not assigned to this camp.', 'CAMP_SCOPE_FORBIDDEN');
      }

      const allowed = {
        CONFIRMED: ['CHECKED_IN', 'NO_SHOW'],
        NO_SHOW: ['CHECKED_IN'],
        CHECKED_IN: ['COMPLETED', 'NO_SHOW'],
        COMPLETED: [],
        CANCELLED: [],
      };
      if (!(allowed[row.status] || []).includes(next)) {
        throw new ApiError(
          409,
          `Cannot move a ${row.status} booking to ${next}.`,
          'INVALID_ATTENDANCE_TRANSITION',
          { from: row.status, to: next, allowed: allowed[row.status] || [] },
        );
      }

      const now = new Date();
      if (next === 'CHECKED_IN') {
        await conn.query(
          `UPDATE bookings SET status = 'CHECKED_IN', checked_in_at = COALESCE(checked_in_at, NOW()) WHERE id = ?`,
          [bookingId],
        );
        await remindersEngine.cancelForBooking(conn, bookingId);
      } else if (next === 'NO_SHOW') {
        await conn.query(
          `UPDATE bookings SET status = 'NO_SHOW', checked_in_at = NULL WHERE id = ?`,
          [bookingId],
        );
        await remindersEngine.cancelForBooking(conn, bookingId);
      } else {
        await conn.query(`UPDATE bookings SET status = 'COMPLETED' WHERE id = ?`, [bookingId]);
      }

      const checkedInAt = next === 'CHECKED_IN'
        ? (row.checked_in_at ?? now)
        : row.checked_in_at;
      return {
        ...row,
        status: next,
        checked_in_at: checkedInAt,
        beforeStatus: row.status,
        beforeCheckedInAt: row.checked_in_at,
      };
    });

    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'UPDATE_ATTENDANCE',
      targetType: 'booking',
      targetId: bookingId,
      before: { status: booking.beforeStatus, checkedInAt: toIso(booking.beforeCheckedInAt) },
      after: { status: next, checkedInAt: toIso(booking.checked_in_at) },
    });
    emitBounded(io, 'attendance:updated', {
      bookingId,
      campId: Number(booking.camp_id),
      status: next,
    });
    res.json({ booking: publicBooking(booking), status: next });
  }),
);

/* Close a camp day: everyone still CONFIRMED becomes a NO_SHOW, the camp moves
   to COMPLETED, and any queued nudges are cancelled. Idempotent. */
app.post(
  '/api/camps/:campId/close-out',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);

    const result = await withTransaction(async (conn) => {
      const [camps] = await conn.query('SELECT id, status FROM camps WHERE id = ? FOR UPDATE', [
        campId,
      ]);
      if (!camps.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
      if (!(await canManageCamp(req.user, campId, conn))) {
        throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
      }

      const [noShows] = await conn.query(
        `UPDATE bookings SET status = 'NO_SHOW'
         WHERE camp_id = ? AND status = 'CONFIRMED'`,
        [campId],
      );
      await conn.query(
        `UPDATE reminders r JOIN bookings b ON b.id = r.booking_id
         SET r.status = 'CANCELLED'
         WHERE b.camp_id = ? AND r.status IN ('PENDING','SENDING')`,
        [campId],
      );
      await conn.query(`UPDATE camps SET status = 'COMPLETED' WHERE id = ?`, [campId]);

      const [[counts]] = await conn.query(
        `SELECT
           SUM(status = 'CHECKED_IN') AS checked_in,
           SUM(status = 'COMPLETED') AS completed,
           SUM(status = 'NO_SHOW') AS no_show
         FROM bookings WHERE camp_id = ?`,
        [campId],
      );

      return {
        previousStatus: camps[0].status,
        noShowMarked: noShows.affectedRows,
        checkedIn: Number(counts.checked_in || 0),
        completed: Number(counts.completed || 0),
        noShow: Number(counts.no_show || 0),
      };
    });

    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CLOSE_OUT_CAMP',
      targetType: 'camp',
      targetId: campId,
      before: { status: result.previousStatus },
      after: { status: 'COMPLETED', noShowMarked: result.noShowMarked },
    });
    emitBounded(io, 'camp:closed', { campId, ...result });
    res.json({ status: 'COMPLETED', campId, ...result });
  }),
);

/* ---------------------------------------------------------------------------
 * STAFF ASSIGNMENTS + LOAD BALANCER
 * ------------------------------------------------------------------------- */
app.get(
  '/api/camps/:campId/staff',
  asyncHandler(async (req, res) => {
    // Public endpoint — projection deliberately excludes email and phone.
    const [rows] = await pool.query(
      `SELECT sa.*, u.name
       FROM staff_assignments sa JOIN users u ON u.id = sa.user_id
       WHERE sa.camp_id = ? ORDER BY sa.role_at_camp, u.name`,
      [req.params.campId],
    );
    res.json({ staff: rows.map(publicStaff) });
  }),
);

/* ---------------------------------------------------------------------------
 * CAMP DAY CONTROL ROOM — real-time board for organizers
 * Slot fill, check-in queue, staff status, no-show countdown.
 * ------------------------------------------------------------------------- */

app.get(
  '/api/camps/:campId/control-room',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }

    const [camps] = await pool.query(
      'SELECT id, title, venue, camp_date, start_time, end_time, status FROM camps WHERE id = ?',
      [campId],
    );
    if (!camps.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const camp = camps[0];

    // Slot fill board
    const [slots] = await pool.query(
      `SELECT id, slot_index, start_time, end_time, capacity, booked_count
       FROM slots WHERE camp_id = ? ORDER BY slot_index`,
      [campId],
    );
    const slotBoard = slots.map((s) => ({
      id: s.id,
      slotIndex: s.slot_index,
      startTime: s.start_time,
      endTime: s.end_time,
      capacity: Number(s.capacity),
      booked: Number(s.booked_count),
      remaining: Number(s.capacity) - Number(s.booked_count),
      fillPct: Number(s.capacity) ? Math.round((Number(s.booked_count) / Number(s.capacity)) * 100) : 0,
    }));

    // Check-in queue (checked-in patients, earliest first)
    const [checkedIn] = await pool.query(
      `SELECT b.id, b.token_number, b.checked_in_at, u.name AS patient_name,
              s.start_time, s.end_time
       FROM bookings b
       JOIN users u ON u.id = b.patient_id
       JOIN slots s ON s.id = b.slot_id
       WHERE b.camp_id = ? AND b.status = 'CHECKED_IN'
        ORDER BY b.checked_in_at ASC, b.id ASC`,
      [campId],
    );

    // Explainable no-show risk score (rule-based heuristic, NOT AI prediction)
    const [history] = await pool.query(
      `SELECT patient_id,
              SUM(status = 'NO_SHOW') AS no_shows,
              SUM(status IN ('CHECKED_IN','NO_SHOW')) AS total
       FROM bookings
       GROUP BY patient_id`,
    );
    const riskByPatient = {};
    for (const h of history) {
      const total = Number(h.total || 0);
      const noShows = Number(h.no_shows || 0);
      const score = total ? noShows / total : null;
      let level = 'Low';
      let reason = 'No prior booking history';
      if (score !== null) {
        if (score > 0.6) level = 'High';
        else if (score > 0.3) level = 'Medium';
        reason = `${noShows} no-show in ${total} past booking${total === 1 ? '' : 's'}`;
      }
      riskByPatient[Number(h.patient_id)] = { level, score, reason };
    }
    const [patientIds] = await pool.query(
      `SELECT b.id AS booking_id, b.patient_id FROM bookings b WHERE b.camp_id = ? AND b.status = 'CHECKED_IN'`,
      [campId],
    );
    const riskMap = {};
    for (const p of patientIds) {
      riskMap[p.booking_id] = riskByPatient[Number(p.patient_id)] || { level: 'Low', score: null, reason: 'No prior booking history' };
    }

    // Staff status with load warnings
    const [staff] = await pool.query(
      `SELECT sa.id, sa.user_id, sa.role_at_camp, sa.shift_start, sa.shift_end,
              sa.expected_load_per_hour, sa.max_patients_per_hour, sa.duties,
              u.name
       FROM staff_assignments sa
       JOIN users u ON u.id = sa.user_id
       WHERE sa.camp_id = ?
        ORDER BY sa.role_at_camp, u.name`,
      [campId],
    );
    const staffBoard = staff.map((s) => ({
      id: s.id,
      userId: s.user_id,
      name: s.name,
      roleAtCamp: s.role_at_camp,
      shiftStart: s.shift_start,
      shiftEnd: s.shift_end,
      expectedLoadPerHour: Number(s.expected_load_per_hour),
      maxPatientsPerHour: Number(s.max_patients_per_hour),
      duties: s.duties,
      loadWarning: Number(s.expected_load_per_hour) > Number(s.max_patients_per_hour),
    }));

    // No-show / attendance stats
    const [[stats]] = await pool.query(
      `SELECT
         SUM(status = 'CHECKED_IN') AS checked_in,
         SUM(status = 'NO_SHOW') AS no_show,
         SUM(status = 'CONFIRMED') AS confirmed,
         SUM(status = 'CANCELLED') AS cancelled,
         COUNT(*) AS total
       FROM bookings WHERE camp_id = ?`,
      [campId],
    );

    const now = Date.now();
    const campStart = new Date(String(camp.camp_date) + ' ' + String(camp.start_time)).getTime();
    const minutesToStart = Math.round((campStart - now) / 60000);

    return res.json({
      camp: { id: camp.id, title: camp.title, venue: camp.venue, campDate: camp.camp_date, status: camp.status },
      slots: slotBoard,
      checkedIn: checkedIn.map((row) => {
        const risk = riskMap[row.id] || { level: 'Low', score: null, reason: 'No prior booking history' };
        return {
          id: row.id,
          tokenNumber: row.token_number,
          patientName: row.patient_name,
          checkedInAt: row.checked_in_at,
          slot: `${row.start_time} – ${row.end_time}`,
          noShowRisk: risk,
        };
      }),
      staff: staffBoard,
      stats: {
        checkedIn: Number(stats.checked_in || 0),
        noShow: Number(stats.no_show || 0),
        confirmed: Number(stats.confirmed || 0),
        cancelled: Number(stats.cancelled || 0),
        total: Number(stats.total || 0),
      },
      minutesToStart: minutesToStart > 0 ? minutesToStart : 0,
    });
  }),
);

app.get(
  '/api/staff/me',
  authenticate,
  requireRole('DOCTOR', 'VOLUNTEER', 'ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT sa.*, c.title, c.venue, c.camp_date, c.start_time AS camp_start,
              c.end_time AS camp_end, c.status
       FROM staff_assignments sa
       JOIN camps c ON c.id = sa.camp_id
       WHERE sa.user_id = ?
       ORDER BY c.camp_date ASC`,
      [req.user.id],
    );
    res.json({
      assignments: rows.map((row) => ({
        ...publicStaff({ ...row, name: req.user.name }),
        campTitle: row.title,
        venue: row.venue,
        campDate: row.camp_date,
        campStart: row.camp_start,
        campEnd: row.camp_end,
        campStatus: row.status,
      })),
    });
  }),
);

app.post(
  '/api/camps/:campId/staff',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.staffAssignSchema),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);
    const {
      userId,
      roleAtCamp = 'DOCTOR',
      shiftStart,
      shiftEnd,
      expectedLoadPerHour = 0,
      maxPatientsPerHour = 20,
      duties = '',
    } = req.body || {};

    if (!userId || !shiftStart || !shiftEnd) {
      throw new ApiError(400, 'userId, shiftStart and shiftEnd are required.', 'VALIDATION');
    }
    if (!['DOCTOR', 'VOLUNTEER', 'NURSE', 'COORDINATOR'].includes(roleAtCamp)) {
      throw new ApiError(400, 'Invalid camp role.', 'INVALID_ROLE');
    }
    if (parseTimeToMinutes(shiftEnd) <= parseTimeToMinutes(shiftStart)) {
      throw new ApiError(400, 'shiftEnd must be after shiftStart.', 'INVALID_SHIFT');
    }

    const staff = await withTransaction(async (conn) => {
      // Serialise staffing changes for this humans' calendar on the user row so
      // two organizers cannot slip overlapping shifts in at the same instant.
      const [userRows] = await conn.query(
        'SELECT id, role FROM users WHERE id = ? AND is_active = 1 FOR UPDATE',
        [userId],
      );
      if (!userRows.length) throw new ApiError(404, 'Staff user not found.', 'USER_NOT_FOUND');

      const [campRows] = await conn.query('SELECT id, camp_date FROM camps WHERE id = ?', [campId]);
      if (!campRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
      if (!(await canManageCamp(req.user, campId, conn))) {
        throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
      }
      const campDate = campRows[0].camp_date;

      const [sameCamp] = await conn.query(
        'SELECT id FROM staff_assignments WHERE camp_id = ? AND user_id = ? LIMIT 1 FOR UPDATE',
        [campId, Number(userId)],
      );
      if (sameCamp.length) {
        throw new ApiError(409, 'This user is already assigned to the camp.', 'STAFF_ALREADY_ASSIGNED');
      }

      // Half-open interval overlap: [start, end) ∩ [start, end) ≠ ∅
      const [conflicts] = await conn.query(
        `SELECT sa.id, sa.shift_start, sa.shift_end, c.id AS camp_id, c.title, c.camp_date
         FROM staff_assignments sa
         JOIN camps c ON c.id = sa.camp_id
         WHERE sa.user_id = ? AND c.camp_date = ? AND sa.camp_id <> ?
           AND sa.shift_start < ? AND sa.shift_end > ?
         FOR UPDATE`,
        [Number(userId), campDate, campId, shiftEnd, shiftStart],
      );
      if (conflicts.length) {
        throw new ApiError(
          409,
          'This staff member is already assigned to an overlapping shift that day.',
          'STAFF_OVERLAP',
          {
            conflicts: conflicts.map((row) => ({
              assignmentId: row.id,
              campId: row.camp_id,
              campTitle: row.title,
              shiftStart: row.shift_start,
              shiftEnd: row.shift_end,
            })),
          },
        );
      }

      const [insert] = await conn.query(
        `INSERT INTO staff_assignments
           (camp_id, user_id, role_at_camp, shift_start, shift_end,
            expected_load_per_hour, max_patients_per_hour, duties)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          campId,
          Number(userId),
          roleAtCamp,
          shiftStart,
          shiftEnd,
          Number(expectedLoadPerHour),
          Number(maxPatientsPerHour),
          String(duties),
        ],
      );
      const [rows] = await conn.query(
        `SELECT sa.*, u.name
         FROM staff_assignments sa JOIN users u ON u.id = sa.user_id WHERE sa.id = ?`,
        [insert.insertId],
      );
      return publicStaff(rows[0]);
    });

    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'ASSIGN_STAFF',
      targetType: 'staff_assignment',
      targetId: staff.id,
      before: null,
      after: { campId, userId: staff.userId, roleAtCamp: staff.roleAtCamp },
    });
    emitBounded(io, 'staff:assigned', { campId, staff });
    res.status(201).json({
      staff,
      warning: staff.loadWarning
        ? {
            severity: 'CLINICAL_LOAD',
            message: `${staff.name} assigned ${staff.expectedLoadPerHour} patients/hr — exceeds ${staff.maxPatientsPerHour}/hr safe threshold. Rebalance the shift or add another doctor.`,
          }
        : null,
    });
  }),
);

app.delete(
  '/api/staff/:id',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const staffId = Number(req.params.id);
    const [beforeRows] = await pool.query('SELECT * FROM staff_assignments WHERE id = ?', [staffId]);
    if (!beforeRows.length) throw new ApiError(404, 'Assignment not found.', 'STAFF_NOT_FOUND');
    if (!(await canManageCamp(req.user, beforeRows[0].camp_id))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const [result] = await pool.query('DELETE FROM staff_assignments WHERE id = ?', [staffId]);
    if (!result.affectedRows) throw new ApiError(404, 'Assignment not found.', 'STAFF_NOT_FOUND');
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'REMOVE_STAFF',
      targetType: 'staff_assignment',
      targetId: staffId,
      before: beforeRows[0],
      after: null,
    });
    emitBounded(io, 'staff:removed', { staffId });
    res.json({ deleted: true, staffId: Number(req.params.id) });
  }),
);

/* ---------------------------------------------------------------------------
 * ADMIN ANALYTICS, CAPACITY ADVISOR, USER MANAGEMENT, NOTIFICATIONS, CSV
 * ------------------------------------------------------------------------- */

app.get(
  '/api/admin/analytics',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (_req, res) => {
    res.json(await buildAnalytics());
  }),
);

app.get(
  '/api/admin/capacity-advisor',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  validateQuery(schemas.advisorQuerySchema),
  asyncHandler(async (req, res) => {
    const { physicalCapacity, alphaMax } = req.query;
    res.json(await buildCapacityAdvisor(physicalCapacity, alphaMax));
  }),
);

/* ---------------------------------------------------------------------------
 * OPS READINESS + PROVIDER SELF-TEST
 * ------------------------------------------------------------------------- */

app.get(
  '/api/admin/ops/readiness',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (_req, res) => {
    res.json(await buildOpsReadiness());
  }),
);

/**
 * Operator-initiated provider check. It sends one real message through the
 * configured gateway to the signed-in admin's own address. With no gateway the
 * sandbox reports `simulated: true` — the endpoint never pretends a message
 * left the server. Every attempt is written to the audit log.
 */
app.post(
  '/api/admin/ops/delivery-test',
  authenticate,
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const channel = String(req.body?.channel || '').trim().toUpperCase();
    if (!['EMAIL', 'SMS'].includes(channel)) {
      throw new ApiError(400, 'channel must be EMAIL or SMS.', 'VALIDATION');
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, phone FROM users WHERE id = ? AND is_active = 1',
      [req.user.id],
    );
    if (!rows.length) throw new ApiError(401, 'User no longer active.', 'USER_INACTIVE');

    const recipient = channel === 'EMAIL' ? rows[0].email : rows[0].phone;
    if (!recipient) {
      throw new ApiError(
        409,
        `No ${channel === 'EMAIL' ? 'email address' : 'mobile number'} is stored on this admin account.`,
        'NO_RECIPIENT',
      );
    }

    const provider = channel === 'EMAIL' ? providers.email : providers.sms;
    const testedAt = new Date().toISOString();
    const text = channel === 'SMS'
      ? `CHSC delivery test: ${channel} gateway check at ${testedAt}. Provider ${provider.name}. No booking or patient data is included.`
      : [
        'CHSC delivery configuration test',
        '',
        `Sent at: ${testedAt}`,
        `Channel: ${channel}`,
        `Provider: ${provider.name}`,
        `Public base: ${publicBaseUrl(process.env)}`,
        '',
        'This is an operator-initiated connectivity test. It contains no booking, patient or clinical data.',
        'A patient-facing message is only marked SENT when the provider accepts it.',
      ].join('\n');

    try {
      const result = await provider.send({
        to: recipient,
        subject: `CHSC delivery test · ${channel}`,
        text,
        ...(channel === 'EMAIL' ? { replyTo: process.env.MAIL_REPLY_TO || undefined } : {}),
      });
      const simulated = Boolean(result.simulated);
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'DELIVERY_TEST',
        targetType: 'provider',
        targetId: null,
        after: {
          channel,
          provider: provider.name,
          simulated,
          reference: result.reference || null,
          testedAt,
        },
      });
      res.json({
        ok: true,
        channel,
        provider: provider.name,
        live: Boolean(provider.live),
        simulated,
        delivered: !simulated,
        reference: result.reference || null,
        recipient: redactRecipient(recipient),
        testedAt,
        message: simulated
          ? 'No live provider is configured. Nothing left the server — this attempt is labelled Sandbox.'
          : 'The provider accepted the test message. Final delivery depends on the mailbox or carrier.',
      });
    } catch (error) {
      const reason = String(error?.message || error || 'Provider rejected the message.').slice(0, 300);
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'DELIVERY_TEST_FAILED',
        targetType: 'provider',
        targetId: null,
        after: { channel, provider: provider.name, error: reason, testedAt },
      });
      throw new ApiError(
        502,
        `${provider.name} rejected the test message: ${reason}`,
        'PROVIDER_ERROR',
        { channel, provider: provider.name },
      );
    }
  }),
);

app.get(
  '/api/admin/notifications',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (req, res) => {
    const paging = parsePagination(req.query);
    if (!paging) throw new ApiError(400, 'Invalid pagination.', 'INVALID_PAGINATION');
    const [rows] = await pool.query(
      'SELECT * FROM notifications_log ORDER BY sent_at DESC, id DESC LIMIT ? OFFSET ?',
      [paging.limit, paging.offset],
    );
    const [[{ total }]] = await pool.query('SELECT COUNT(*) AS total FROM notifications_log');
    res.json({
      notifications: rows.map(publicNotification),
      pagination: buildPagination(Number(total), paging),
    });
  }),
);

app.post(
  '/api/admin/notifications/:id/retry',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new ApiError(400, 'Invalid notification id.', 'VALIDATION');
    }
    const [rows] = await pool.query('SELECT * FROM notifications_log WHERE id = ?', [id]);
    if (!rows.length) throw new ApiError(404, 'Notification not found.', 'NOTIFICATION_NOT_FOUND');

    const meta = providerMeta(rows[0].channel);
    if (!meta.live) {
      throw new ApiError(
        409,
        `${rows[0].channel} provider is not configured. Configure SMTP/SMS credentials before retrying a real delivery.`,
        'PROVIDER_NOT_CONFIGURED',
        { channel: rows[0].channel, provider: meta.name },
      );
    }

    const delivered = await deliverNotification(rows[0], { force: true });
    const [fresh] = await pool.query('SELECT * FROM notifications_log WHERE id = ?', [id]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'RETRY_NOTIFICATION',
      targetType: 'notification',
      targetId: id,
      before: { status: rows[0].status },
      after: { status: fresh[0]?.status || delivered?.status || 'UNKNOWN' },
    });
    emitBounded(io, 'admin:notifications-changed', { id, status: fresh[0]?.status });
    res.json({
      notification: publicNotification(fresh[0]),
      message:
        fresh[0]?.status === 'SENT'
          ? 'Provider accepted the message.'
          : `Delivery finished with status ${fresh[0]?.status || 'UNKNOWN'}.`,
    });
  }),
);

app.get(
  '/api/admin/users',
  authenticate,
  // Organizers need an assignable-person list for the staff matrix. Serve them
  // a minimal, PII-free projection; full account administration stays admin-only.
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (req, res) => {
    const paging = parsePagination(req.query);
    if (!paging) throw new ApiError(400, 'Invalid pagination.', 'INVALID_PAGINATION');
    const parsedQuery = schemas.adminUserQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      throw new ApiError(400, 'Invalid user query.', 'VALIDATION_FAILED', {
        issues: issuesOf(parsedQuery.error),
      });
    }
    const q = parsedQuery.data.q.trim();
    const where = q ? 'WHERE name LIKE ? OR email LIKE ? OR phone LIKE ?' : '';
    const params = q ? [`%${q}%`, `%${q}%`, `%${q}%`] : [];
    const isAdmin = req.user.role === 'ADMIN';
    const columns = isAdmin
      ? 'id, name, email, phone, role, age_group, preferred_language, is_active, last_login_at, created_at'
      : 'id, name, role, is_active';
    const [rows] = await pool.query(
      `SELECT ${columns}
       FROM users ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, paging.limit, paging.offset],
    );
    const [[{ total }]] = await pool.query(`SELECT COUNT(*) AS total FROM users ${where}`, params);
    res.json({
      users: rows.map((row) => (isAdmin ? safeUser(row) : {
        id: row.id,
        name: row.name,
        role: row.role,
        isActive: Boolean(row.is_active),
      })),
      pagination: buildPagination(Number(total), paging),
      provenance: 'live-mysql',
    });
  }),
);

app.patch(
  '/api/admin/users/:id/role',
  authenticate,
  requireRole('ADMIN'),
  validateBody(schemas.adminRoleSchema),
  asyncHandler(async (req, res) => {
    const role = req.body.role;
    if (Number(req.params.id) === req.user.id && role !== 'ADMIN') {
      throw new ApiError(409, 'You cannot remove your own admin role.', 'SELF_DEMOTION');
    }
    const [beforeRows] = await pool.query('SELECT role FROM users WHERE id = ?', [req.params.id]);
    if (!beforeRows.length) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');
    const previousRole = beforeRows[0].role;
    const [result] = await pool.query('UPDATE users SET role = ? WHERE id = ?', [
      role,
      req.params.id,
    ]);
    if (!result.affectedRows) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');
    const [rows] = await pool.query(
      `SELECT id, name, email, phone, role, age_group, preferred_language, is_active, created_at
       FROM users WHERE id = ?`,
      [req.params.id],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CHANGE_USER_ROLE',
      targetType: 'user',
      targetId: Number(req.params.id),
      before: { role: previousRole },
      after: { role },
    });
    emitBounded(io, 'admin:users-changed', { reason: 'role', userId: Number(req.params.id) });
    res.json({ user: safeUser(rows[0]) });
  }),
);

app.patch(
  '/api/admin/users/:id/status',
  authenticate,
  requireRole('ADMIN'),
  validateBody(schemas.adminStatusSchema),
  asyncHandler(async (req, res) => {
    const active = req.body.isActive ? 1 : 0;
    if (Number(req.params.id) === req.user.id && !active) {
      throw new ApiError(409, 'You cannot deactivate your own account.', 'SELF_DEACTIVATION');
    }
    const [beforeRows] = await pool.query('SELECT is_active FROM users WHERE id = ?', [req.params.id]);
    if (!beforeRows.length) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');
    const wasActive = Boolean(beforeRows[0].is_active);
    const [result] = await pool.query('UPDATE users SET is_active = ? WHERE id = ?', [
      active,
      req.params.id,
    ]);
    if (!result.affectedRows) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CHANGE_USER_STATUS',
      targetType: 'user',
      targetId: Number(req.params.id),
      before: { isActive: wasActive },
      after: { isActive: Boolean(active) },
    });
    emitBounded(io, 'admin:users-changed', { reason: 'status', userId: Number(req.params.id) });
    res.json({ userId: Number(req.params.id), isActive: Boolean(active) });
  }),
);

app.post(
  '/api/admin/reminders/run',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (_req, res) => {
    const result = await runReminderSweep('manual');
    res.json({
      ...result,
      note: 'Reminders are claimed with SELECT … FOR UPDATE SKIP LOCKED; a booking/type pair can only be sent once per claim and retries back off exponentially.',
    });
  }),
);

/** Manual, idempotent equivalent of the hold/promotion expiry cron. */
app.post(
  '/api/admin/holds/expire',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (_req, res) => {
    const result = await runHoldExpirySweep('manual');
    res.json({
      ...result,
      bookingHoldMinutes: BOOKING_HOLD_MINUTES,
      promotionHoldMinutes: PROMOTION_HOLD_MINUTES,
      note: 'Expired HELD bookings release their seat; expired promotions hand it to the next FIFO waiter.',
    });
  }),
);

app.get(
  '/api/admin/reports/export.csv',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (_req, res) => {
    // Aggregate slots and bookings in separate subqueries first. Joining both
    // detail tables directly produced a cartesian product (S × B rows), which
    // inflated capacity, booked and attendance figures.
    const [rows] = await pool.query(
      `SELECT c.title, c.venue, c.camp_date, c.status,
              COALESCE(cap.capacity, 0) AS capacity,
              COALESCE(cap.booked, 0) AS booked,
              COALESCE(att.attended, 0) AS attended,
              COALESCE(att.no_shows, 0) AS no_shows
       FROM camps c
       LEFT JOIN (
         SELECT camp_id, SUM(capacity) AS capacity, SUM(booked_count) AS booked
         FROM slots GROUP BY camp_id
       ) cap ON cap.camp_id = c.id
       LEFT JOIN (
         SELECT camp_id,
                SUM(status = 'CHECKED_IN') AS attended,
                SUM(status = 'NO_SHOW') AS no_shows
         FROM bookings GROUP BY camp_id
       ) att ON att.camp_id = c.id
       ORDER BY c.camp_date DESC`,
    );
    const header = 'Camp,Venue,Date,Status,Capacity,Booked,Attended,No-Shows,Attendance Rate %';
    const lines = rows.map((row) => {
      const checked = Number(row.attended || 0);
      const noShow = Number(row.no_shows || 0);
      const rate = checked + noShow ? ((checked / (checked + noShow)) * 100).toFixed(1) : '0.0';
      return [
        `"${String(row.title).replaceAll('"', '""')}"`,
        `"${String(row.venue).replaceAll('"', '""')}"`,
        row.camp_date,
        row.status,
        row.capacity,
        row.booked,
        checked,
        noShow,
        rate,
      ].join(',');
    });
    const csv = `\ufeff${header}\n${lines.join('\n')}`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="CHSC_Report_${todayIso()}.csv"`,
    );
    res.send(csv);
  }),
);

/* ---------------------------------------------------------------------------
 * PRIVACY: RIGHT TO ERASURE (DPDP Act 2023, data minimisation)
 * ------------------------------------------------------------------------- */

app.delete(
  '/api/users/me/purge',
  authenticate,
  asyncHandler(async (req, res) => {
    const outcome = await withTransaction(async (conn) => {
      const [users] = await conn.query('SELECT id, role FROM users WHERE id = ? FOR UPDATE', [
        req.user.id,
      ]);
      if (!users.length) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');

      const [active] = await conn.query(
        `SELECT id, slot_id, status FROM bookings
         WHERE patient_id = ? AND status IN ('CONFIRMED','CHECKED_IN') FOR UPDATE`,
        [req.user.id],
      );

      for (const booking of active) {
        await decrementBookedCount(conn, booking.slot_id);
      }
      await conn.query('UPDATE waitlist SET status = "CANCELLED" WHERE patient_id = ?', [
        req.user.id,
      ]);
      // DPDP-compliant anonymisation in place: keep the row (and therefore all
      // historical bookings, waitlist entries and analytics FKs) but destroy
      // every direct identifier. A one-way random hash makes the old password
      // unusable while the account is deactivated.
      const id = req.user.id;
      const purgeHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      await conn.query(
        `UPDATE users
         SET name = 'Purged User', email = ?, phone = ?, password_hash = ?,
             age_group = NULL, is_active = 0
         WHERE id = ?`,
        [`purged.${id}@anonymized.invalid`, `PURGED-${id}`, purgeHash, id],
      );
      // Notification history also carries recipient addresses and message bodies
      // with patient names — scrub those without deleting the audit trail.
      await conn.query(
        `UPDATE notifications_log
         SET recipient = ?, subject = NULL, message = 'Content removed by user erasure request.', payload = NULL
         WHERE user_id = ?`,
        [`purged.${id}@anonymized.invalid`, id],
      );
      // Browser push endpoints identify a device, so erasure removes every
      // subscription along with the direct contact fields.
      await conn.query('DELETE FROM push_subscriptions WHERE user_id = ?', [id]);

      return {
        purged: true,
        activeBookingsReleased: active.length,
        purgedUserId: id,
      };
    });

    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'PURGE_USER_DATA',
      targetType: 'user',
      targetId: req.user.id,
      before: { identifierPresent: true },
      after: { identifierPresent: false, activeBookingsReleased: outcome.activeBookingsReleased },
    });
    emitBounded(io, 'privacy:purged', {
      userId: outcome.purgedUserId,
      at: new Date().toISOString(),
      message: 'Personal data anonymised; active seats released.',
    });
    res.json({
      ...outcome,
      message:
        'Your personal data has been purged. Only non-identifying camp capacity counters remain.',
      legalNote:
        'Data minimisation: CHSC never stores medical history, diagnosis, prescriptions or reports.',
    });
  }),
);

/* ---------------------------------------------------------------------------
 * ADMIN AUDIT LOG — who changed what, and when
 * ------------------------------------------------------------------------- */

app.get(
  '/api/admin/audit-log',
  authenticate,
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const paging = parsePagination(req.query);
    if (!paging) throw new ApiError(400, 'Invalid pagination.', 'INVALID_PAGINATION');
    const [rows] = await pool.query(
      `SELECT al.*, u.name AS actor_name
       FROM audit_log al
       LEFT JOIN users u ON u.id = al.actor_id
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT ? OFFSET ?`,
      [paging.limit, paging.offset],
    );
    const [[{ total }]] = await pool.query('SELECT COUNT(*) AS total FROM audit_log');
    res.json({
      audit: rows.map((r) => ({
        id: r.id,
        actorId: r.actor_id,
        actorName: r.actor_name || r.actor_id,
        action: r.action,
        targetType: r.target_type,
        targetId: r.target_id,
        // mysql2 already decodes JSON columns to objects; a raw string only
        // appears on older drivers. Never JSON.parse an object (it throws
        // "[object Object] is not valid JSON" and 500s the whole page).
        before: decodeJsonColumn(r.before),
        after: decodeJsonColumn(r.after),
        createdAt: r.created_at,
      })),
      pagination: buildPagination(Number(total), paging),
    });
  }),
);

/* ---------------------------------------------------------------------------
 * EXTENDED WORKFLOWS — patients, organizers, staff and administrators
 * ------------------------------------------------------------------------- */

function publicWaitlist(row) {
  if (!row) return null;
  return {
    id: row.id,
    campId: row.camp_id,
    slotId: row.slot_id,
    patientId: row.patient_id,
    patientName: row.patient_name || null,
    position: Number(row.position),
    status: row.status,
    createdAt: row.created_at,
    promotedAt: row.promoted_at,
    promotionExpiresAt: row.promotion_expires_at,
  };
}

function publicFeedback(row) {
  if (!row) return null;
  return {
    id: row.id,
    bookingId: row.booking_id,
    rating: Number(row.rating),
    comment: row.comment || '',
    submittedAt: row.submitted_at,
  };
}

function publicServiceRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    bookingId: row.booking_id,
    serviceName: row.service_name,
    outcome: row.outcome || '',
    recordedBy: row.recorded_by,
    recordedAt: row.recorded_at,
  };
}

function publicVisitNote(row) {
  if (!row) return null;
  return {
    id: row.id,
    bookingId: row.booking_id,
    note: row.note,
    recordedBy: row.recorded_by,
    createdAt: row.created_at,
  };
}

function makeTempPassword() {
  return `CHSC${crypto.randomBytes(9).toString('base64url').slice(0, 12)}9`;
}

/**
 * Organizer-initiated FIFO promotion. It uses the same row locks and seat
 * invariant as automatic promotion, but records an explicit manual_override
 * audit trail with the organizer's reason.
 */
async function manualPromoteWaiter(conn, { waitlistId, campId, reason, actor }) {
  const [rows] = await conn.query(
    `SELECT w.*, p.name AS patient_name, p.phone, p.email,
            s.capacity, s.booked_count, s.start_time, s.end_time,
            c.title AS camp_title, c.venue, c.address, c.city,
            c.latitude, c.longitude, c.camp_date, c.status AS camp_status
       FROM waitlist w
       JOIN users p ON p.id = w.patient_id
       JOIN slots s ON s.id = w.slot_id
       JOIN camps c ON c.id = w.camp_id
      WHERE w.id = ? AND w.camp_id = ? AND w.status = 'WAITING' FOR UPDATE`,
    [waitlistId, campId],
  );
  if (!rows.length) {
    throw new ApiError(404, 'That waiting entry was not found.', 'WAITLIST_ENTRY_NOT_FOUND');
  }
  const waiter = rows[0];
  if (waiter.camp_status !== 'PUBLISHED') {
    throw new ApiError(409, 'This camp is not accepting registrations.', 'CAMP_NOT_OPEN');
  }
  if (Number(waiter.booked_count) >= Number(waiter.capacity)) {
    throw new ApiError(409, 'This slot is full. Free a seat before promoting a waiter.', 'SLOT_FULL');
  }

  const [existing] = await conn.query(
    'SELECT * FROM bookings WHERE slot_id = ? AND patient_id = ? FOR UPDATE',
    [waiter.slot_id, waiter.patient_id],
  );
  if (existing.some((row) => ACTIVE_BOOKING_STATUSES.includes(row.status))) {
    throw new ApiError(409, 'This patient already holds an active seat.', 'ALREADY_ACTIVE');
  }

  const booking = await createHoldBooking(conn, {
    slot: { id: waiter.slot_id, start_time: waiter.start_time, end_time: waiter.end_time },
    camp: { id: campId },
    patient: { id: waiter.patient_id, name: waiter.patient_name, phone: waiter.phone, email: waiter.email },
    minutes: PROMOTION_HOLD_MINUTES,
    existing: existing[0] || null,
  });
  const [seatUpdate] = await conn.query(
    'UPDATE slots SET booked_count = booked_count + 1 WHERE id = ? AND booked_count < capacity',
    [waiter.slot_id],
  );
  if (seatUpdate.affectedRows !== 1) {
    throw new ApiError(409, 'The seat changed while promoting. Please retry.', 'SEAT_RACE_RETRY');
  }
  await conn.query(
    `UPDATE waitlist SET status = 'PROMOTED', promoted_at = NOW(), promotion_expires_at = ?
      WHERE id = ?`,
    [booking.hold_expires_at, waiter.id],
  );

  const details = bookingMessageDetails({
    booking,
    patient: { name: waiter.patient_name },
    camp: { ...waiter, title: waiter.camp_title },
    slot: waiter,
  });
  const built = buildMessages('WAITLIST_PROMOTED', details);
  const notifications = [
    await insertNotification(conn, {
      bookingId: booking.id,
      userId: waiter.patient_id,
      channel: 'SMS',
      type: 'WAITLIST_PROMOTED',
      recipient: waiter.phone,
      message: built.sms,
      provider: providerFor('SMS'),
      status: 'PENDING',
      eventKey: `manual-promotion-${waiter.id}`,
      payload: details,
    }),
    ...(await emailNotifications(conn, {
      bookingId: booking.id,
      userId: waiter.patient_id,
      channel: 'EMAIL',
      type: 'WAITLIST_PROMOTED',
      recipient: waiter.email,
      subject: built.subject,
      message: built.text,
      provider: providerFor('EMAIL'),
      status: 'PENDING',
      eventKey: `manual-promotion-${waiter.id}`,
      payload: details,
    })),
  ];

  return {
    booking,
    waiter,
    notifications,
    audit: auditEvent(
      'MANUAL_PROMOTE_WAITLIST',
      'booking',
      booking.id,
      { waitlistStatus: 'WAITING', position: Number(waiter.position) },
      {
        status: 'HELD',
        waitlistStatus: 'PROMOTED',
        manual_override: true,
        reason,
        actorId: actor.id,
      },
    ),
  };
}

/* -------------------------------- PATIENT -------------------------------- */

app.get(
  '/api/family',
  authenticate,
  requireRole('PATIENT'),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      'SELECT * FROM family_members WHERE patient_id = ? ORDER BY id ASC',
      [req.user.id],
    );
    res.json({ members: rows.map(publicFamilyMember), provenance: 'live-mysql' });
  }),
);

app.post(
  '/api/family',
  authenticate,
  requireRole('PATIENT'),
  validateBody(schemas.familyMemberSchema),
  asyncHandler(async (req, res) => {
    const { name, age, relationship } = req.body;
    const [result] = await pool.query(
      'INSERT INTO family_members (patient_id, name, age, relationship) VALUES (?, ?, ?, ?)',
      [req.user.id, name, age, relationship],
    );
    const [rows] = await pool.query('SELECT * FROM family_members WHERE id = ?', [result.insertId]);
    const member = publicFamilyMember(rows[0]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'ADD_FAMILY_MEMBER',
      targetType: 'family_member',
      targetId: member.id,
      after: { name: member.name, relationship: member.relationship },
    });
    emitBounded(io.to(`user:${req.user.id}`), 'family:changed', { memberId: member.id });
    res.status(201).json({ member });
  }),
);

app.delete(
  '/api/family/:id',
  authenticate,
  requireRole('PATIENT'),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const [rows] = await pool.query(
      'SELECT * FROM family_members WHERE id = ? AND patient_id = ?',
      [id, req.user.id],
    );
    if (!rows.length) throw new ApiError(404, 'Family member not found.', 'FAMILY_MEMBER_NOT_FOUND');
    await pool.query('DELETE FROM family_members WHERE id = ?', [id]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'DELETE_FAMILY_MEMBER',
      targetType: 'family_member',
      targetId: id,
      before: { name: rows[0].name },
    });
    emitBounded(io.to(`user:${req.user.id}`), 'family:changed', { memberId: id, deleted: true });
    res.json({ deleted: true, id });
  }),
);

function assertBookingOwner(req, bookingId) {
  const id = Number(bookingId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(400, 'Invalid booking id.', 'VALIDATION');
  }
  return id;
}

async function loadOwnedBooking(conn, bookingId, userId) {
  const [rows] = await conn.query(
    `SELECT b.*, fm.name AS family_member_name, f.id AS feedback_id, f.rating AS feedback_rating,
            f.comment AS feedback_comment, f.submitted_at AS feedback_submitted_at,
            EXISTS(SELECT 1 FROM prescreening p WHERE p.booking_id = b.id) AS prescreened
       FROM bookings b
       LEFT JOIN family_members fm ON fm.id = b.family_member_id
       LEFT JOIN feedback f ON f.booking_id = b.id
      WHERE b.id = ? AND b.patient_id = ?`,
    [bookingId, userId],
  );
  if (!rows.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
  return rows[0];
}

app.get(
  '/api/bookings/:id/prescreening',
  authenticate,
  requireRole('PATIENT'),
  asyncHandler(async (req, res) => {
    const bookingId = assertBookingOwner(req, req.params.id);
    await loadOwnedBooking(pool, bookingId, req.user.id);
    const [rows] = await pool.query('SELECT * FROM prescreening WHERE booking_id = ?', [bookingId]);
    if (!rows.length) return res.json({ prescreening: null });
    const row = rows[0];
    return res.json({
      prescreening: {
        ageGroup: row.age_group,
        conditions: decodeJsonColumn(row.conditions) || [],
        mobilityNeeds: Boolean(row.mobility_needs),
        preferredLanguage: row.preferred_language,
        emergencyContactName: row.emergency_contact_name,
        emergencyContactPhone: row.emergency_contact_phone,
        createdAt: row.created_at,
      },
      provenance: 'live-mysql',
    });
  }),
);

app.post(
  '/api/bookings/:id/prescreening',
  authenticate,
  requireRole('PATIENT'),
  validateBody(schemas.prescreeningSchema),
  asyncHandler(async (req, res) => {
    const bookingId = assertBookingOwner(req, req.params.id);
    const before = await loadOwnedBooking(pool, bookingId, req.user.id);
    if (!['HELD', 'CONFIRMED', 'CHECKED_IN'].includes(before.status)) {
      throw new ApiError(409, 'Pre-screening can only be completed for an active booking.', 'BOOKING_NOT_ACTIVE');
    }
    const p = req.body;
    await pool.query(
      `INSERT INTO prescreening
         (booking_id, age_group, conditions, mobility_needs, preferred_language,
          emergency_contact_name, emergency_contact_phone)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         age_group = VALUES(age_group), conditions = VALUES(conditions),
         mobility_needs = VALUES(mobility_needs), preferred_language = VALUES(preferred_language),
         emergency_contact_name = VALUES(emergency_contact_name),
         emergency_contact_phone = VALUES(emergency_contact_phone)`,
      [
        bookingId,
        p.ageGroup,
        JSON.stringify(p.conditions),
        p.mobilityNeeds ? 1 : 0,
        p.preferredLanguage,
        p.emergencyContactName,
        p.emergencyContactPhone,
      ],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'SAVE_PRESCREENING',
      targetType: 'booking',
      targetId: bookingId,
      before: { prescreened: Boolean(before.prescreened) },
      after: { ageGroup: p.ageGroup, conditions: p.conditions },
    });
    emitBounded(io.to(`user:${req.user.id}`), 'prescreening:saved', { bookingId });
    res.status(201).json({ bookingId, prescreening: p, provenance: 'live-mysql' });
  }),
);

app.post(
  '/api/bookings/:id/feedback',
  authenticate,
  requireRole('PATIENT'),
  validateBody(schemas.feedbackSchema),
  asyncHandler(async (req, res) => {
    const bookingId = assertBookingOwner(req, req.params.id);
    const booking = await loadOwnedBooking(pool, bookingId, req.user.id);
    if (!['CONFIRMED', 'CHECKED_IN', 'COMPLETED'].includes(booking.status)) {
      throw new ApiError(409, 'Feedback opens after a confirmed visit.', 'FEEDBACK_NOT_ELIGIBLE');
    }
    if (booking.feedback_id) {
      throw new ApiError(409, 'You have already submitted feedback for this appointment.', 'FEEDBACK_EXISTS');
    }
    const outcome = await withTransaction(async (conn) => {
      // Lock the booking so two concurrent submissions cannot both pass the
      // duplicate check and race into the unique feedback key.
      const [locked] = await conn.query(
        'SELECT status FROM bookings WHERE id = ? FOR UPDATE',
        [bookingId],
      );
      if (!locked.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
      if (!['CONFIRMED', 'CHECKED_IN', 'COMPLETED'].includes(locked[0].status)) {
        throw new ApiError(409, 'Feedback opens after a confirmed visit.', 'FEEDBACK_NOT_ELIGIBLE');
      }
      const [existingFeedback] = await conn.query(
        'SELECT id FROM feedback WHERE booking_id = ? LIMIT 1',
        [bookingId],
      );
      if (existingFeedback.length) {
        throw new ApiError(409, 'You have already submitted feedback for this appointment.', 'FEEDBACK_EXISTS');
      }
      const [result] = await conn.query(
        'INSERT INTO feedback (booking_id, rating, comment) VALUES (?, ?, ?)',
        [bookingId, req.body.rating, req.body.comment || ''],
      );
      await conn.query(
        `UPDATE camps
            SET avg_feedback_rating = (
              SELECT ROUND(AVG(f.rating), 2) FROM feedback f
              JOIN bookings b2 ON b2.id = f.booking_id WHERE b2.camp_id = camps.id
            )
          WHERE id = ?`,
        [booking.camp_id],
      );
      const [rows] = await conn.query('SELECT * FROM feedback WHERE id = ?', [result.insertId]);
      return rows[0];
    });
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'SUBMIT_FEEDBACK',
      targetType: 'booking',
      targetId: bookingId,
      after: { rating: req.body.rating },
    });
    emitBounded(io.to(`camp:${booking.camp_id}`), 'feedback:new', {
      bookingId,
      rating: req.body.rating,
    });
    res.status(201).json({ feedback: publicFeedback(outcome) });
  }),
);

app.get(
  '/api/feedback/organizer',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const campId = req.query.campId ? Number(req.query.campId) : null;
    if (campId && (!Number.isInteger(campId) || campId <= 0)) {
      throw new ApiError(400, 'Invalid campId.', 'VALIDATION');
    }
    const isAdmin = req.user.role === 'ADMIN';
    let where = '';
    const params = [];
    if (campId) {
      if (!isAdmin && !(await canManageCamp(req.user, campId))) {
        throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
      }
      where = 'WHERE b.camp_id = ?';
      params.push(campId);
    } else if (!isAdmin) {
      // Without an explicit camp, organizers still only see feedback for
      // camps they own or are assigned to manage.
      where = `WHERE c.created_by = ? OR EXISTS (
        SELECT 1 FROM staff_assignments sa WHERE sa.camp_id = c.id AND sa.user_id = ?
      )`;
      params.push(req.user.id, req.user.id);
    }
    const [rows] = await pool.query(
      `SELECT f.*, b.camp_id, c.title AS camp_title, u.name AS patient_name
         FROM feedback f JOIN bookings b ON b.id = f.booking_id
         JOIN camps c ON c.id = b.camp_id JOIN users u ON u.id = b.patient_id
         ${where} ORDER BY f.submitted_at DESC, f.id DESC LIMIT 200`,
      params,
    );
    const [[summary]] = await pool.query(
      `SELECT COUNT(*) AS responses, COALESCE(ROUND(AVG(f.rating), 2), 0) AS averageRating
         FROM feedback f JOIN bookings b ON b.id = f.booking_id ${where}`,
      params,
    );
    res.json({
      feedback: rows.map((row) => ({ ...publicFeedback(row), campId: row.camp_id, campTitle: row.camp_title, patientName: row.patient_name })),
      summary: {
        responses: Number(summary.responses || 0),
        averageRating: Number(summary.averageRating || 0),
      },
      provenance: 'live-mysql',
    });
  }),
);

/* ------------------------------ ORGANIZER ------------------------------- */

app.get(
  '/api/camp-templates',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (_req, res) => {
    res.json({ templates: CAMP_TEMPLATES, provenance: 'catalog' });
  }),
);

app.post(
  '/api/camps/:id/clone',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.campCloneSchema),
  asyncHandler(async (req, res) => {
    const sourceId = Number(req.params.id);
    const [sourceRows] = await pool.query('SELECT * FROM camps WHERE id = ?', [sourceId]);
    if (!sourceRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    if (!(await canManageCamp(req.user, sourceId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const source = sourceRows[0];
    const b = req.body;
    const settings = await loadOrgSettings();
    const needsApproval = settings.requireCampApproval && req.user.role !== 'ADMIN';
    const status = b.status === 'PUBLISHED' && !needsApproval ? 'PUBLISHED' : 'DRAFT';
    const campId = await withTransaction(async (conn) => {
      const [result] = await conn.query(
        `INSERT INTO camps
           (title, description_en, description_kn, venue, address, city, latitude, longitude,
            camp_date, start_time, end_time, slot_duration_mins, total_capacity, physical_capacity,
            status, camp_type, service_checklist, avg_service_time_mins, approval_status,
            created_by, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          b.title || `${source.title} — copy`,
          source.description_en,
          source.description_kn,
          b.venue || source.venue,
          b.address || source.address,
          source.city,
          source.latitude,
          source.longitude,
          b.campDate,
          b.startTime,
          b.endTime,
          source.slot_duration_mins,
          source.total_capacity,
          source.physical_capacity,
          status,
          source.camp_type,
          source.service_checklist,
          source.avg_service_time_mins,
          needsApproval ? 'PENDING' : 'APPROVED',
          req.user.id,
          !needsApproval && req.user.role === 'ADMIN' ? req.user.id : null,
          !needsApproval && req.user.role === 'ADMIN' ? new Date() : null,
        ],
      );
      const id = result.insertId;
      // Regenerate the cloned slots for the requested window; copying the old
      // slot times verbatim would leave bookings outside the new camp hours.
      const plan = buildSlotPlan(
        b.startTime,
        b.endTime,
        source.slot_duration_mins,
        source.total_capacity,
      );
      for (const slot of plan) {
        await conn.query(
          `INSERT INTO slots (camp_id, slot_index, start_time, end_time, capacity, booked_count)
           VALUES (?, ?, ?, ?, ?, 0)`,
          [id, slot.slotIndex, slot.startTime, slot.endTime, slot.capacity],
        );
      }
      const [items] = await conn.query('SELECT item FROM camp_checklist WHERE camp_id = ?', [sourceId]);
      for (const item of items) {
        await conn.query('INSERT INTO camp_checklist (camp_id, item) VALUES (?, ?)', [id, item.item]);
      }
      return id;
    });
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CLONE_CAMP',
      targetType: 'camp',
      targetId: campId,
      after: { sourceCampId: sourceId, status },
    });
    const camp = await loadCampBundle(campId);
    emitBounded(io, 'camp:updated', { campId, clonedFrom: sourceId });
    res.status(201).json({ camp });
  }),
);

app.get(
  '/api/camps/:campId/checklist',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN', 'DOCTOR', 'VOLUNTEER'),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const [rows] = await pool.query(
      `SELECT cc.*, u.name AS done_by_name FROM camp_checklist cc
       LEFT JOIN users u ON u.id = cc.done_by
       WHERE cc.camp_id = ? ORDER BY cc.id ASC`,
      [campId],
    );
    res.json({ items: rows.map(publicChecklistItem), provenance: 'live-mysql' });
  }),
);

app.post(
  '/api/camps/:campId/checklist',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.checklistItemSchema),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);
    if (!Number.isInteger(campId) || !(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const [campRows] = await pool.query('SELECT id FROM camps WHERE id = ?', [campId]);
    if (!campRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const [result] = await pool.query(
      'INSERT INTO camp_checklist (camp_id, item) VALUES (?, ?)',
      [campId, req.body.item],
    );
    const [rows] = await pool.query('SELECT * FROM camp_checklist WHERE id = ?', [result.insertId]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'ADD_CHECKLIST_ITEM',
      targetType: 'camp_checklist',
      targetId: result.insertId,
      after: { campId, item: req.body.item },
    });
    emitBounded(io.to(`camp:${campId}`), 'checklist:changed', { campId, itemId: result.insertId });
    res.status(201).json({ item: publicChecklistItem(rows[0]) });
  }),
);

app.patch(
  '/api/checklist/:id',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN', 'DOCTOR', 'VOLUNTEER'),
  validateBody(schemas.checklistUpdateSchema),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const [beforeRows] = await pool.query('SELECT * FROM camp_checklist WHERE id = ?', [id]);
    if (!beforeRows.length) throw new ApiError(404, 'Checklist item not found.', 'CHECKLIST_NOT_FOUND');
    if (!(await canManageCamp(req.user, beforeRows[0].camp_id))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const done = Boolean(req.body.isDone);
    await pool.query(
      'UPDATE camp_checklist SET is_done = ?, done_by = ?, done_at = ? WHERE id = ?',
      [done ? 1 : 0, done ? req.user.id : null, done ? new Date() : null, id],
    );
    const [rows] = await pool.query(
      `SELECT cc.*, u.name AS done_by_name FROM camp_checklist cc
       LEFT JOIN users u ON u.id = cc.done_by WHERE cc.id = ?`,
      [id],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'UPDATE_CHECKLIST_ITEM',
      targetType: 'camp_checklist',
      targetId: id,
      before: { isDone: Boolean(beforeRows[0].is_done) },
      after: { isDone: done },
    });
    emitBounded(io.to(`camp:${beforeRows[0].camp_id}`), 'checklist:changed', { campId: beforeRows[0].camp_id, itemId: id });
    res.json({ item: publicChecklistItem(rows[0]) });
  }),
);

app.delete(
  '/api/checklist/:id',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM camp_checklist WHERE id = ?', [id]);
    if (!rows.length) throw new ApiError(404, 'Checklist item not found.', 'CHECKLIST_NOT_FOUND');
    if (!(await canManageCamp(req.user, rows[0].camp_id))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    await pool.query('DELETE FROM camp_checklist WHERE id = ?', [id]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'DELETE_CHECKLIST_ITEM',
      targetType: 'camp_checklist',
      targetId: id,
      before: { item: rows[0].item },
    });
    emitBounded(io.to(`camp:${rows[0].camp_id}`), 'checklist:changed', { campId: rows[0].camp_id, itemId: id, deleted: true });
    res.json({ deleted: true, id });
  }),
);

app.get(
  '/api/camps/:campId/waitlist',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN', 'DOCTOR', 'VOLUNTEER'),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const [rows] = await pool.query(
      `SELECT w.*, p.name AS patient_name FROM waitlist w
       JOIN users p ON p.id = w.patient_id
       WHERE w.camp_id = ? ORDER BY w.status = 'WAITING' DESC, w.position ASC, w.id ASC LIMIT 200`,
      [campId],
    );
    res.json({ waitlist: rows.map(publicWaitlist), provenance: 'live-mysql' });
  }),
);

app.post(
  '/api/camps/:campId/waitlist/:waitlistId/promote',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.promoteSchema),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);
    const waitlistId = Number(req.params.waitlistId);
    if (!Number.isInteger(campId) || !Number.isInteger(waitlistId)) {
      throw new ApiError(400, 'Invalid promotion target.', 'VALIDATION');
    }
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const outcome = await withTransaction((conn) =>
      manualPromoteWaiter(conn, {
        waitlistId,
        campId,
        reason: req.body.reason,
        actor: req.user,
      }),
    );
    publishNotifications(outcome.notifications);
    await auditLog({ actorId: req.user.id, actorName: req.user.name, ...outcome.audit });
    const queue = await emitQueueUpdate(campId);
    emitBounded(io.to(`camp:${campId}`), 'waitlist:promoted', {
      booking: safeSocketBooking(outcome.booking),
      waitlistId,
      manualOverride: true,
    });
    res.json({
      status: 'PROMOTED',
      booking: publicBooking(outcome.booking),
      patient: publicPromotedPatient({
        id: outcome.waiter.patient_id,
        name: outcome.waiter.patient_name,
      }),
      manualOverride: true,
      reason: req.body.reason,
      queue,
    });
  }),
);

app.post(
  '/api/announcements',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.broadcastSchema),
  asyncHandler(async (req, res) => {
    const { subject, message, audience } = req.body;
    let roleClause = '';
    const params = [];
    if (audience === 'PATIENTS') roleClause = "AND role = 'PATIENT'";
    if (audience === 'STAFF') roleClause = "AND role IN ('DOCTOR','VOLUNTEER','ADMIN','ORGANIZER')";
    const [users] = await pool.query(
      `SELECT id, name, email, phone FROM users
       WHERE is_active = 1 AND email IS NOT NULL AND TRIM(email) <> '' ${roleClause}
       ORDER BY id ASC`,
      params,
    );
    const provider = providerFor('EMAIL');
    const organizationName = (await loadOrgSettings()).organizationName;
    const announcementText = `${organizationName} announcement — ${subject}\n\n${message}\n\nThis is a camp service update. No payment is requested.`;
    const eventKeyBase = `announcement-${Date.now()}`;
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'BROADCAST_ANNOUNCEMENT',
      targetType: 'announcement',
      targetId: null,
      after: { audience, subject, recipientCount: users.length },
    });
    emitBounded(io, 'announcement:new', { subject, audience, recipientCount: users.length });
    res.status(202).json({
      status: 'QUEUED',
      subject,
      audience,
      recipientCount: users.length,
      message: `${users.length} real account${users.length === 1 ? '' : 's'} queued for this announcement.`,
    });
    // Fan-out runs after the response, in bounded chunks, so a large real user
    // table cannot exhaust the pool or block the request. Every row is a real
    // MySQL insert; QUEUED never claims delivery that has not happened yet.
    setImmediate(async () => {
      const chunkSize = 100;
      for (let index = 0; index < users.length; index += chunkSize) {
        try {
          const results = await Promise.allSettled(
            users.slice(index, index + chunkSize).map((user) => emailNotifications(pool, {
              bookingId: null,
              userId: user.id,
              channel: 'EMAIL',
              type: 'ANNOUNCEMENT',
              recipient: user.email,
              subject,
              message: announcementText,
              provider,
              eventKey: `${eventKeyBase}-${user.id}`,
              payload: { subject, message, audience },
            })),
          );
          const batch = results.flatMap((result) => {
            if (result.status === 'fulfilled') return result.value;
            console.warn('[announcement fan-out]', String(result.reason?.message || result.reason).slice(0, 200));
            return [];
          });
          publishNotifications(batch);
        } catch (error) {
          console.warn('[announcement fan-out]', String(error.message || error).slice(0, 200));
        }
      }
    });
  }),
);

/* ------------------------------- STAFF ---------------------------------- */

app.post(
  '/api/checkin/lookup',
  authenticate,
  requireRole('DOCTOR', 'VOLUNTEER', 'ORGANIZER', 'ADMIN'),
  validateBody(schemas.checkinLookupSchema),
  asyncHandler(async (req, res) => {
    const { phone, campId } = req.body;
    const token = extractTicketToken(req.body?.token);
    const clauses = ['b.status IN (\'CONFIRMED\',\'CHECKED_IN\',\'COMPLETED\')'];
    const params = [];
    if (phone) {
      clauses.push('p.phone = ?');
      params.push(phone);
    }
    if (token) {
      clauses.push('(b.qr_token = ? OR b.token_number = ?)');
      params.push(token, token);
    }
    if (campId) {
      clauses.push('b.camp_id = ?');
      params.push(campId);
    }
    const privileged = req.user.role === 'ADMIN';
    if (!privileged) {
      // Staff see only assigned camps. Organizers see camps they own or were
      // explicitly assigned to manage; the ORGANIZER role alone is not a
      // blanket pass over every patient in the system.
      if (req.user.role === 'ORGANIZER') {
        clauses.push(`EXISTS (
          SELECT 1 FROM camps c2 WHERE c2.id = b.camp_id
          AND (c2.created_by = ? OR EXISTS (
            SELECT 1 FROM staff_assignments sa WHERE sa.camp_id = b.camp_id AND sa.user_id = ?
          ))
        )`);
        params.push(req.user.id, req.user.id);
      } else {
        clauses.push(`EXISTS (SELECT 1 FROM staff_assignments sa WHERE sa.user_id = ? AND sa.camp_id = b.camp_id)`);
        params.push(req.user.id);
      }
      if (campId && !(await canManageCamp(req.user, campId))) {
        throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
      }
    }
    const [rows] = await pool.query(
      `SELECT b.id, b.camp_id, b.qr_token, b.token_number, b.status, b.checked_in_at,
              p.name AS patient_name, p.phone, c.title AS camp_title, c.camp_date,
              s.start_time, s.end_time
         FROM bookings b
         JOIN users p ON p.id = b.patient_id
         JOIN camps c ON c.id = b.camp_id
         JOIN slots s ON s.id = b.slot_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY c.camp_date DESC, s.start_time ASC LIMIT 20`,
      params,
    );
    res.json({
      matches: rows.map((row) => ({
        id: row.id,
        qrToken: row.qr_token,
        tokenNumber: row.token_number,
        status: row.status,
        checkedInAt: row.checked_in_at,
        patientName: row.patient_name,
        phone: row.phone,
        campId: row.camp_id,
        campTitle: row.camp_title,
        campDate: row.camp_date,
        startTime: row.start_time,
        endTime: row.end_time,
      })),
      provenance: 'live-mysql',
    });
  }),
);

app.get(
  '/api/camps/:campId/service-queue',
  authenticate,
  requireRole('DOCTOR', 'VOLUNTEER', 'ORGANIZER', 'ADMIN'),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.campId);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    res.json(await getServiceQueueSnapshot(campId));
  }),
);

async function assertStaffCampScope(user, bookingId, conn = pool) {
  const [rows] = await conn.query('SELECT camp_id FROM bookings WHERE id = ?', [bookingId]);
  if (!rows.length) throw new ApiError(404, 'Booking not found.', 'BOOKING_NOT_FOUND');
  if (!(await canManageCamp(user, rows[0].camp_id, conn))) {
    throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
  }
  return Number(rows[0].camp_id);
}

app.post(
  '/api/bookings/:id/service-records',
  authenticate,
  requireRole('DOCTOR', 'VOLUNTEER', 'ORGANIZER', 'ADMIN'),
  validateBody(schemas.serviceRecordSchema),
  asyncHandler(async (req, res) => {
    const bookingId = assertBookingOwner(req, req.params.id);
    let campId;
    const outcome = await withTransaction(async (conn) => {
      campId = await assertStaffCampScope(req.user, bookingId, conn);
      const [bookingRows] = await conn.query('SELECT * FROM bookings WHERE id = ? FOR UPDATE', [bookingId]);
      const booking = bookingRows[0];
      if (!['CHECKED_IN', 'COMPLETED'].includes(booking.status)) {
        throw new ApiError(409, 'The patient must be checked in before recording a service.', 'NOT_CHECKED_IN');
      }
      const [previous] = await conn.query(
        'SELECT * FROM service_records WHERE booking_id = ? AND service_name = ? ORDER BY id DESC LIMIT 1',
        [bookingId, req.body.serviceName],
      );
      await conn.query(
        'DELETE FROM service_records WHERE booking_id = ? AND service_name = ?',
        [bookingId, req.body.serviceName],
      );
      const [result] = await conn.query(
        'INSERT INTO service_records (booking_id, service_name, outcome, recorded_by) VALUES (?, ?, ?, ?)',
        [bookingId, req.body.serviceName, req.body.outcome || '', req.user.id],
      );
      if (req.body.complete && booking.status !== 'COMPLETED') {
        await conn.query("UPDATE bookings SET status = 'COMPLETED' WHERE id = ?", [bookingId]);
      }
      const [rows] = await conn.query('SELECT * FROM service_records WHERE id = ?', [result.insertId]);
      return {
        record: rows[0],
        audit: auditEvent(
          'RECORD_SERVICE',
          'booking',
          bookingId,
          previous.length ? { serviceName: req.body.serviceName, outcome: previous[0].outcome } : null,
          { serviceName: req.body.serviceName, outcome: req.body.outcome, complete: Boolean(req.body.complete) },
        ),
      };
    });
    await auditLog({ actorId: req.user.id, actorName: req.user.name, ...outcome.audit });
    const queue = await emitQueueUpdate(campId);
    emitBounded(io.to(`camp:${campId}`), 'service:recorded', { bookingId, record: publicServiceRecord(outcome.record) });
    res.status(201).json({ record: publicServiceRecord(outcome.record), queue });
  }),
);

app.post(
  '/api/bookings/:id/notes',
  authenticate,
  requireRole('DOCTOR', 'VOLUNTEER', 'ORGANIZER', 'ADMIN'),
  validateBody(schemas.noteSchema),
  asyncHandler(async (req, res) => {
    const bookingId = assertBookingOwner(req, req.params.id);
    const campId = await assertStaffCampScope(req.user, bookingId);
    const [result] = await pool.query(
      'INSERT INTO visit_notes (booking_id, note, recorded_by) VALUES (?, ?, ?)',
      [bookingId, req.body.note, req.user.id],
    );
    const [rows] = await pool.query('SELECT * FROM visit_notes WHERE id = ?', [result.insertId]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'ADD_VISIT_NOTE',
      targetType: 'booking',
      targetId: bookingId,
      after: { noteLength: req.body.note.length },
    });
    emitBounded(io.to(`camp:${campId}`), 'note:added', { bookingId, noteId: result.insertId });
    res.status(201).json({ note: publicVisitNote(rows[0]) });
  }),
);

/* --------------------------- WALK-IN REGISTRATION ------------------------ */

app.post(
  '/api/walkins',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN', 'DOCTOR', 'VOLUNTEER'),
  validateBody(schemas.walkinSchema),
  asyncHandler(async (req, res) => {
    const slotId = Number(req.body.slotId);
    const outcome = await withTransaction(async (conn) => {
      const [slotRows] = await conn.query(
        `SELECT s.*, c.title, c.venue, c.address, c.city, c.latitude, c.longitude,
                c.camp_date, c.status AS camp_status
           FROM slots s JOIN camps c ON c.id = s.camp_id WHERE s.id = ? FOR UPDATE`,
        [slotId],
      );
      if (!slotRows.length) throw new ApiError(404, 'Slot not found.', 'SLOT_NOT_FOUND');
      const slot = slotRows[0];
      if (slot.camp_status !== 'PUBLISHED') {
        throw new ApiError(409, 'This camp is not accepting registrations.', 'CAMP_NOT_OPEN');
      }
      if (!(await canManageCamp(req.user, slot.camp_id, conn))) {
        throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
      }

      const [userRows] = await conn.query('SELECT * FROM users WHERE phone = ? FOR UPDATE', [req.body.phone]);
      if (userRows.length && (userRows[0].role !== 'PATIENT' || !userRows[0].is_active)) {
        throw new ApiError(409, 'That phone belongs to a staff or inactive account.', 'PHONE_NOT_PATIENT');
      }
      let patient = userRows[0];
      let temporaryPassword = null;
      if (!patient) {
        temporaryPassword = makeTempPassword();
        const hash = await bcrypt.hash(temporaryPassword, 10);
        // Walk-in accounts can be phone-only. A synthetic @chsc.local address
        // would be a fabricated delivery target, so store NULL instead.
        let insert;
        try {
          [insert] = await conn.query(
            `INSERT INTO users (name, email, phone, password_hash, role, preferred_language)
             VALUES (?, ?, ?, ?, 'PATIENT', 'en')`,
            [req.body.name, req.body.email || null, req.body.phone, hash],
          );
        } catch (error) {
          if (error.code === 'ER_DUP_ENTRY') {
            throw new ApiError(409, 'That email is already registered.', 'USER_EXISTS');
          }
          throw error;
        }
        const [fresh] = await conn.query('SELECT * FROM users WHERE id = ?', [insert.insertId]);
        patient = fresh[0];
      }

      const [existing] = await conn.query(
        `SELECT * FROM bookings WHERE patient_id = ? AND camp_id = ?
          AND status IN (${ACTIVE_BOOKING_STATUSES.map(() => '?').join(',')}) FOR UPDATE`,
        [patient.id, slot.camp_id, ...ACTIVE_BOOKING_STATUSES],
      );
      if (existing.length) {
        throw new ApiError(409, 'This patient already has an active booking at this camp.', 'ALREADY_BOOKED_IN_CAMP');
      }

      if (Number(slot.booked_count) >= Number(slot.capacity)) {
        if (!req.body.joinWaitlist) {
          throw new ApiError(409, 'This slot is full. Join the waitlist instead.', 'SLOT_FULL');
        }
        const [waitingRows] = await conn.query(
          `SELECT id, position FROM waitlist
           WHERE slot_id = ? AND status = 'WAITING'
           ORDER BY created_at ASC, id ASC FOR UPDATE`,
          [slotId],
        );
        const [existingWait] = await conn.query(
          `SELECT id, position FROM waitlist
           WHERE slot_id = ? AND patient_id = ? AND status = 'WAITING' LIMIT 1`,
          [slotId, patient.id],
        );
        let waitRow = existingWait[0];
        if (!waitRow) {
          const position = waitingRows.length + 1;
          const [waitInsert] = await conn.query(
            `INSERT INTO waitlist (slot_id, camp_id, patient_id, position, status)
             VALUES (?, ?, ?, ?, 'WAITING')`,
            [slotId, slot.camp_id, patient.id, position],
          );
          waitRow = { id: waitInsert.insertId, position };
        }
        return {
          kind: 'waitlisted',
          waitlistId: waitRow.id,
          waitlistPosition: Number(waitRow.position),
          patient,
          createdUserId: userRows.length ? null : patient.id,
          temporaryPassword,
          notifications: [],
          campId: slot.camp_id,
          audit: auditEvent(
            'WALKIN_REGISTRATION',
            'waitlist',
            waitRow.id,
            null,
            { source: 'WALKIN', phone: patient.phone, slotId, waitlisted: true },
          ),
        };
      }

      const [seatUpdate] = await conn.query(
        'UPDATE slots SET booked_count = booked_count + 1 WHERE id = ? AND booked_count < capacity',
        [slotId],
      );
      if (seatUpdate.affectedRows !== 1) {
        throw new ApiError(409, 'The seat changed while registering. Please retry.', 'SEAT_RACE_RETRY');
      }
      const [insert] = await conn.query(
        `INSERT INTO bookings
           (slot_id, camp_id, patient_id, qr_token, token_number, status, source, travel_mode)
         VALUES (?, ?, ?, ?, ?, 'CONFIRMED', 'WALKIN', 'WALK')`,
        [slotId, slot.camp_id, patient.id, makeQrToken(), makeTokenNumber()],
      );
      const [bookingRows] = await conn.query('SELECT * FROM bookings WHERE id = ?', [insert.insertId]);
      const booking = bookingRows[0];
      await remindersEngine.scheduleForBooking(conn, {
        bookingId: booking.id,
        campDate: slot.camp_date,
        startTime: slot.start_time,
      });
      const details = bookingMessageDetails({ booking, patient, camp: slot, slot });
      const built = buildMessages('BOOKING_CONFIRMED', details);
      const notifications = [
        await insertNotification(conn, {
          bookingId: booking.id,
          userId: patient.id,
          channel: 'SMS',
          type: 'BOOKING_CONFIRMED',
          recipient: patient.phone,
          message: built.sms,
          provider: providerFor('SMS'),
          status: 'PENDING',
          eventKey: `walkin-${booking.id}`,
          payload: details,
        }),
      ];
      if (patient.email) {
        notifications.push(await insertNotification(conn, {
          bookingId: booking.id,
          userId: patient.id,
          channel: 'EMAIL',
          type: 'BOOKING_CONFIRMED',
          recipient: patient.email,
          subject: built.subject,
          message: built.text,
          provider: providerFor('EMAIL'),
          status: 'PENDING',
          eventKey: `walkin-${booking.id}`,
          payload: details,
        }));
      }
      return {
        kind: 'confirmed',
        booking,
        waitlistId: null,
        waitlistPosition: null,
        patient,
        createdUserId: userRows.length ? null : patient.id,
        temporaryPassword,
        notifications,
        campId: slot.camp_id,
        audit: auditEvent(
          'WALKIN_REGISTRATION',
          'booking',
          booking.id,
          null,
          { source: 'WALKIN', phone: patient.phone, slotId, waitlisted: false },
        ),
      };
    });

    publishNotifications(outcome.notifications);
    if (outcome.createdUserId) {
      await auditLog({
        actorId: req.user.id,
        actorName: req.user.name,
        action: 'CREATE_USER',
        targetType: 'user',
        targetId: outcome.createdUserId,
        after: { role: 'PATIENT', source: 'WALKIN' },
      });
    }
    if (outcome.audit) {
      await auditLog({ actorId: req.user.id, actorName: req.user.name, ...outcome.audit });
    }
    if (outcome.kind === 'waitlisted') {
      // No outbound notifications are queued for a waitlist entry, so mirror
      // this desk event into the patient's inbox explicitly.
      await insertInAppNotification(pool, {
        userId: outcome.patient.id,
        type: 'WAITLIST_JOINED',
        message: 'You were added to the camp waitlist at the registration desk.',
      });
    }
    const queue = await emitQueueUpdate(outcome.campId);
    emitBounded(io, 'walkin:registered', { campId: outcome.campId, kind: outcome.kind });
    res.status(201).json({
      status: outcome.kind === 'confirmed' ? 'CONFIRMED' : 'WAITLISTED',
      kind: outcome.kind,
      waitlistId: outcome.waitlistId || null,
      waitlistPosition: outcome.waitlistPosition || null,
      booking: outcome.booking ? publicBooking(outcome.booking) : null,
      patient: { id: outcome.patient.id, name: outcome.patient.name, phone: outcome.patient.phone },
      // Shown once. This is a real generated credential, never a demo value.
      temporaryPassword: outcome.temporaryPassword,
      queue,
    });
  }),
);

/* --------------------------- IN-APP INBOX ------------------------------- */

app.get(
  '/api/notifications/inbox',
  authenticate,
  asyncHandler(async (req, res) => {
    const paging = parsePagination(req.query);
    if (!paging) throw new ApiError(400, 'Invalid pagination.', 'INVALID_PAGINATION');
    const [rows] = await pool.query(
      `SELECT * FROM in_app_notifications WHERE user_id = ?
       ORDER BY is_read ASC, id DESC LIMIT ? OFFSET ?`,
      [req.user.id, paging.limit, paging.offset],
    );
    const [[{ total }]] = await pool.query(
      'SELECT COUNT(*) AS total FROM in_app_notifications WHERE user_id = ?',
      [req.user.id],
    );
    const [[{ unread }]] = await pool.query(
      'SELECT COUNT(*) AS unread FROM in_app_notifications WHERE user_id = ? AND is_read = 0',
      [req.user.id],
    );
    res.json({
      notifications: rows.map(publicInApp),
      unread: Number(unread),
      pagination: buildPagination(Number(total), paging),
      provenance: 'live-mysql',
    });
  }),
);

app.patch(
  '/api/notifications/inbox/:id/read',
  authenticate,
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const [rows] = await pool.query(
      'SELECT * FROM in_app_notifications WHERE id = ? AND user_id = ?',
      [id, req.user.id],
    );
    if (!rows.length) throw new ApiError(404, 'Notification not found.', 'NOTIFICATION_NOT_FOUND');
    if (rows[0].is_read) return res.json({ notification: publicInApp(rows[0]), unchanged: true });
    await pool.query('UPDATE in_app_notifications SET is_read = 1 WHERE id = ?', [id]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'READ_IN_APP_NOTIFICATION',
      targetType: 'in_app_notification',
      targetId: id,
    });
    emitBounded(io.to(`user:${req.user.id}`), 'inapp:changed', { userId: req.user.id, id });
    return res.json({ notification: { ...publicInApp(rows[0]), isRead: true } });
  }),
);

app.post(
  '/api/notifications/inbox/read-all',
  authenticate,
  asyncHandler(async (req, res) => {
    const [result] = await pool.query(
      'UPDATE in_app_notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0',
      [req.user.id],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'READ_ALL_IN_APP_NOTIFICATIONS',
      targetType: 'in_app_notification',
      targetId: null,
      after: { updated: result.affectedRows },
    });
    emitBounded(io.to(`user:${req.user.id}`), 'inapp:changed', { userId: req.user.id });
    res.json({ updated: result.affectedRows });
  }),
);

/* ------------------------------ ADMIN ----------------------------------- */

app.get(
  '/api/admin/camps/approvals',
  authenticate,
  requireRole('ADMIN', 'ORGANIZER'),
  asyncHandler(async (req, res) => {
    const isAdmin = req.user.role === 'ADMIN';
    const { camps } = await loadCampCollection({
      where: isAdmin
        ? `c.approval_status = 'PENDING'`
        : `c.approval_status = 'PENDING' AND c.created_by = ?`,
      params: isAdmin ? [] : [req.user.id],
      orderBy: 'c.camp_date ASC, c.id ASC',
    });
    res.json({ camps, provenance: 'live-mysql' });
  }),
);

app.post(
  '/api/admin/camps/:id/approve',
  authenticate,
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.id);
    const [beforeRows] = await pool.query(
      'SELECT approval_status, status FROM camps WHERE id = ?',
      [campId],
    );
    if (!beforeRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    if (beforeRows[0].approval_status !== 'PENDING') {
      throw new ApiError(409, 'Only camps awaiting approval can be approved.', 'APPROVAL_NOT_ACTIONABLE');
    }
    if (!['DRAFT', 'PUBLISHED'].includes(beforeRows[0].status)) {
      throw new ApiError(409, 'This camp can no longer be approved.', 'CAMP_NOT_APPROVABLE');
    }
    await pool.query(
      `UPDATE camps SET approval_status = 'APPROVED', status = 'PUBLISHED',
        rejection_reason = NULL, approved_by = ?, approved_at = NOW() WHERE id = ?`,
      [req.user.id, campId],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'APPROVE_CAMP',
      targetType: 'camp',
      targetId: campId,
      before: beforeRows[0],
      after: { approvalStatus: 'APPROVED', status: 'PUBLISHED' },
    });
    const camp = await loadCampBundle(campId);
    emitBounded(io, 'camp:approved', { campId });
    res.json({ camp });
  }),
);

app.post(
  '/api/admin/camps/:id/reject',
  authenticate,
  requireRole('ADMIN'),
  validateBody(schemas.campApprovalSchema),
  asyncHandler(async (req, res) => {
    if (!req.body.reason) {
      throw new ApiError(400, 'A rejection reason is required.', 'VALIDATION');
    }
    const campId = Number(req.params.id);
    const [beforeRows] = await pool.query(
      'SELECT approval_status, status FROM camps WHERE id = ?',
      [campId],
    );
    if (!beforeRows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    if (beforeRows[0].approval_status !== 'PENDING' || beforeRows[0].status !== 'DRAFT') {
      throw new ApiError(409, 'Only pending draft camps can be rejected.', 'APPROVAL_NOT_ACTIONABLE');
    }
    await pool.query(
      `UPDATE camps SET approval_status = 'REJECTED', status = 'DRAFT',
        rejection_reason = ?, approved_by = NULL, approved_at = NULL WHERE id = ?`,
      [req.body.reason, campId],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'REJECT_CAMP',
      targetType: 'camp',
      targetId: campId,
      before: beforeRows[0],
      after: { approvalStatus: 'REJECTED', status: 'DRAFT', reason: req.body.reason },
    });
    const camp = await loadCampBundle(campId);
    emitBounded(io, 'camp:rejected', { campId });
    res.json({ camp });
  }),
);

app.post(
  '/api/camps/:id/submit-approval',
  authenticate,
  requireRole('ORGANIZER', 'ADMIN'),
  validateBody(schemas.resubmitApprovalSchema),
  asyncHandler(async (req, res) => {
    const campId = Number(req.params.id);
    if (!(await canManageCamp(req.user, campId))) {
      throw new ApiError(403, 'You are not assigned to manage this camp.', 'CAMP_SCOPE_FORBIDDEN');
    }
    const [rows] = await pool.query(
      'SELECT title, status, approval_status FROM camps WHERE id = ?',
      [campId],
    );
    if (!rows.length) throw new ApiError(404, 'Camp not found.', 'CAMP_NOT_FOUND');
    const before = rows[0];
    if (before.status !== 'DRAFT') {
      throw new ApiError(409, 'Only draft camps can be submitted for approval.', 'CAMP_NOT_DRAFT');
    }
    if (!['REJECTED', 'PENDING'].includes(before.approval_status)) {
      throw new ApiError(409, 'This camp is already approved.', 'APPROVAL_NOT_ACTIONABLE');
    }
    await pool.query(
      `UPDATE camps SET approval_status = 'PENDING', rejection_reason = NULL,
        approved_by = NULL, approved_at = NULL WHERE id = ?`,
      [campId],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'SUBMIT_CAMP_FOR_APPROVAL',
      targetType: 'camp',
      targetId: campId,
      before: { approvalStatus: before.approval_status },
      after: { approvalStatus: 'PENDING', note: req.body.note || null },
    });
    const camp = await loadCampBundle(campId);
    // Approval decisions are admin-wide, so broadcast globally as well as to
    // the camp room that the submitting organizer may have joined.
    emitBounded(io, 'camp:updated', { campId, approvalStatus: 'PENDING' });
    res.json({ camp });
  }),
);

app.post(
  '/api/admin/users',
  authenticate,
  requireRole('ADMIN'),
  validateBody(schemas.adminUserCreateSchema),
  asyncHandler(async (req, res) => {
    const temporaryPassword = makeTempPassword();
    const hash = await bcrypt.hash(temporaryPassword, 10);
    let userId;
    try {
      const [result] = await pool.query(
        `INSERT INTO users (name, email, phone, password_hash, role, preferred_language)
         VALUES (?, ?, ?, ?, ?, 'en')`,
        [req.body.name, req.body.email, req.body.phone, hash, req.body.role],
      );
      userId = Number(result.insertId);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') {
        throw new ApiError(409, 'Email or phone is already registered.', 'USER_EXISTS');
      }
      throw error;
    }
    const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [userId]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'CREATE_USER',
      targetType: 'user',
      targetId: userId,
      after: { role: req.body.role },
    });
    emitBounded(io, 'admin:users-changed', { reason: 'created', userId });
    res.status(201).json({
      user: safeUser(rows[0]),
      temporaryPassword,
      message: 'Share this one-time password with the account holder. It is not stored in plain text.',
    });
  }),
);

app.post(
  '/api/admin/users/:id/reset-password',
  authenticate,
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT id, name FROM users WHERE id = ?', [id]);
    if (!rows.length) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');
    const temporaryPassword = makeTempPassword();
    const hash = await bcrypt.hash(temporaryPassword, 10);
    // An admin reset must also revoke sessions opened with the old password,
    // otherwise a stolen token outlives the reset it was supposed to invalidate.
    await pool.query(
      'UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?',
      [hash, id],
    );
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'RESET_USER_PASSWORD',
      targetType: 'user',
      targetId: id,
      after: { reset: true },
    });
    emitBounded(io, 'admin:users-changed', { reason: 'password-reset', userId: id });
    res.json({
      userId: id,
      temporaryPassword,
      message: 'Share this one-time password with the account holder. It is not stored in plain text.',
    });
  }),
);

app.delete(
  '/api/admin/users/:id',
  authenticate,
  requireRole('ADMIN'),
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (id === req.user.id) {
      throw new ApiError(409, 'You cannot delete your own account.', 'SELF_DELETE');
    }
    const [rows] = await pool.query('SELECT id, name, email FROM users WHERE id = ?', [id]);
    if (!rows.length) throw new ApiError(404, 'User not found.', 'USER_NOT_FOUND');
    const [[refs]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM bookings WHERE patient_id = ?) AS bookings,
              (SELECT COUNT(*) FROM staff_assignments WHERE user_id = ?) AS assignments,
              (SELECT COUNT(*) FROM service_records WHERE recorded_by = ?) AS serviceRecords,
              (SELECT COUNT(*) FROM visit_notes WHERE recorded_by = ?) AS visitNotes,
              (SELECT COUNT(*) FROM family_members WHERE patient_id = ?) AS familyMembers,
              (SELECT COUNT(*) FROM in_app_notifications WHERE user_id = ?) AS inbox`,
      [id, id, id, id, id, id],
    );
    if (Object.values(refs).some((count) => Number(count) > 0)) {
      throw new ApiError(
        409,
        'This account has booking, staff or clinical history. Deactivate it instead of deleting its audit trail.',
        'USER_HAS_HISTORY',
        refs,
      );
    }
    await pool.query('DELETE FROM users WHERE id = ?', [id]);
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'DELETE_USER',
      targetType: 'user',
      targetId: id,
      before: { email: rows[0].email },
    });
    emitBounded(io, 'admin:users-changed', { reason: 'deleted', userId: id });
    res.json({ deleted: true, id });
  }),
);

app.get(
  '/api/org/settings',
  authenticate,
  asyncHandler(async (_req, res) => {
    res.json(publicOrgSettings(await loadOrgSettings()));
  }),
);

app.put(
  '/api/org/settings',
  authenticate,
  requireRole('ADMIN'),
  validateBody(schemas.orgSettingsSchema),
  asyncHandler(async (req, res) => {
    const b = req.body;
    // A UI toggle must never claim live delivery without real credentials.
    if (
      b.emailProviderMode === 'LIVE' &&
      !(process.env.BREVO_API_KEY || process.env.MAIL_PASS || process.env.SMTP_PASS)
    ) {
      throw new ApiError(
        400,
        'Email LIVE mode needs a configured Brevo API key or SMTP credentials.',
        'EMAIL_CREDENTIALS_REQUIRED',
      );
    }
    if (b.smsProviderMode === 'LIVE') {
      throw new ApiError(400, 'Paid SMS delivery is not part of CHSC. Keep SMS in Sandbox.', 'PAID_SMS_DISABLED');
    }
    const before = publicOrgSettings(await loadOrgSettings());
    await pool.query(
      `INSERT INTO org_settings
         (id, organization_name, logo_url, contact_email, default_slot_duration,
          booking_hold_minutes, require_camp_approval, supported_languages,
          email_provider_mode, sms_provider_mode, updated_by)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         organization_name = VALUES(organization_name), logo_url = VALUES(logo_url),
         contact_email = VALUES(contact_email), default_slot_duration = VALUES(default_slot_duration),
         booking_hold_minutes = VALUES(booking_hold_minutes),
         require_camp_approval = VALUES(require_camp_approval),
         supported_languages = VALUES(supported_languages),
         email_provider_mode = VALUES(email_provider_mode),
         sms_provider_mode = VALUES(sms_provider_mode), updated_by = VALUES(updated_by)`,
      [
        b.organizationName,
        b.logoUrl || null,
        b.contactEmail,
        b.defaultSlotDuration,
        b.bookingHoldMinutes,
        b.requireCampApproval ? 1 : 0,
        JSON.stringify(b.supportedLanguages),
        b.emailProviderMode,
        b.smsProviderMode,
        req.user.id,
      ],
    );
    const after = publicOrgSettings(await loadOrgSettings());
    await auditLog({
      actorId: req.user.id,
      actorName: req.user.name,
      action: 'UPDATE_ORG_SETTINGS',
      targetType: 'org_settings',
      targetId: 1,
      before: { bookingHoldMinutes: before.bookingHoldMinutes, requireCampApproval: before.requireCampApproval },
      after: { bookingHoldMinutes: after.bookingHoldMinutes, requireCampApproval: after.requireCampApproval },
    });
    emitBounded(io, 'org:settings-changed', { bookingHoldMinutes: after.bookingHoldMinutes });
    res.json(after);
  }),
);

/* ---------------------------------------------------------------------------
 * SOCKET.IO
 * ------------------------------------------------------------------------- */

/**
 * Handshake authentication: every socket is tied to a live DB user. Anonymous
 * visitors are rejected so no private event or room can be observed without a
 * session. The frontend treats `Authentication error` as "sign in to enable
 * realtime"; no offline or simulated data is substituted.
 */
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) return next(new Error('Authentication error'));
  try {
    socket.data.user = await userFromToken(token);
    return next();
  } catch (_) {
    return next(new Error('Authentication error'));
  }
});

/** Reject malformed/oversized per-event arguments before doing any work. */
function validSocketCampId(campId) {
  const id = Number(campId);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

io.on('connection', (socket) => {
  const user = socket.data.user || anonymousSocketUser();
  if (user.id) socket.join(`user:${user.id}`);
  emitBounded(socket, 'engine:hello', {
    service: 'CHSC Realtime Engine',
    socketId: socket.id,
    at: new Date().toISOString(),
  });

  socket.on('camp:join', async (campId, callback) => {
    const id = validSocketCampId(campId);
    if (!id) {
      if (typeof callback === 'function') callback({ ok: false, error: 'INVALID_CAMP' });
      return;
    }
    try {
      const allowed = await canJoinCampRoom(user, id);
      if (!allowed) {
        if (typeof callback === 'function') callback({ ok: false, error: 'CAMP_FORBIDDEN' });
        return;
      }
      await socket.join(`camp:${id}`);
      emitBounded(socket, 'camp:joined', { campId: id });
      if (typeof callback === 'function') callback({ ok: true, campId: id });
    } catch (_) {
      if (typeof callback === 'function') callback({ ok: false, error: 'CAMP_JOIN_FAILED' });
    }
  });

  socket.on('camp:leave', (campId) => {
    const id = validSocketCampId(campId);
    if (id) socket.leave(`camp:${id}`);
  });

  socket.on('queue:ping', async (campId, callback) => {
    const id = validSocketCampId(campId);
    if (!id) {
      if (typeof callback === 'function') callback({ ok: false, error: 'INVALID_CAMP' });
      return;
    }
    try {
      const allowed = await canJoinCampRoom(user, id);
      if (!allowed) {
        if (typeof callback === 'function') callback({ ok: false, error: 'CAMP_FORBIDDEN' });
        return;
      }
      const queue = await getQueueSnapshot(id);
      emitBounded(socket, 'queue:updated', queue);
      if (typeof callback === 'function') callback({ ok: true, queue });
    } catch (error) {
      if (typeof callback === 'function') callback({ ok: false, error: 'QUEUE_UNAVAILABLE' });
    }
  });

  socket.on('service:queue-ping', async (campId, callback) => {
    const id = validSocketCampId(campId);
    if (!id) {
      if (typeof callback === 'function') callback({ ok: false, error: 'INVALID_CAMP' });
      return;
    }
    try {
      const allowed = await canJoinCampRoom(user, id);
      if (!allowed) {
        if (typeof callback === 'function') callback({ ok: false, error: 'CAMP_FORBIDDEN' });
        return;
      }
      const queue = await getServiceQueueSnapshot(id);
      emitBounded(socket, 'service:queue:updated', queue);
      if (typeof callback === 'function') callback({ ok: true, queue });
    } catch (_) {
      if (typeof callback === 'function') callback({ ok: false, error: 'QUEUE_UNAVAILABLE' });
    }
  });
});

/* ---------------------------------------------------------------------------
 * OPTIONAL STATIC FRONTEND + ERROR HANDLING
 * ------------------------------------------------------------------------- */

const distDir = path.join(__dirname, '..', 'frontend', 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next();
    return res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.use((req, _res, next) => {
  next(new ApiError(404, `Route not found: ${req.method} ${req.path}`, 'NOT_FOUND'));
});

app.use((error, _req, res, _next) => {
  const status = error.status || (error.code === 'ER_DUP_ENTRY' ? 409 : 500);
  const databaseOffline =
    error.code === 'ECONNREFUSED' ||
    error.code === 'PROTOCOL_CONNECTION_LOST' ||
    error.code === 'ER_ACCESS_DENIED_ERROR' ||
    error.code === 'ER_BAD_DB_ERROR';

  if (status >= 500) {
    // Log metadata only — request bodies can carry PII and must never be echoed.
    console.error('[CHSC server error]', {
      code: error.code,
      status: error.status,
      message: String(error.message || '').slice(0, 300),
      method: _req.method,
      path: _req.path,
      requestId: _req.id,
    });
  }

  // Never leak raw SQL from a unique-key violation.
  let message = error.message || 'Unexpected server error.';
  let code = error.code || 'SERVER_ERROR';
  if (error.code === 'ER_DUP_ENTRY') {
    const raw = String(error.message || '');
    message = 'That record already exists.';
    code = 'DUPLICATE_RECORD';
    if (raw.includes('uq_one_active_booking_per_camp')) {
      message = 'You already have an active booking at this camp. Reschedule it instead.';
      code = 'ALREADY_BOOKED_IN_CAMP';
    } else if (raw.includes('uq_slot_patient')) {
      message = 'You already hold a booking for this slot.';
      code = 'DUPLICATE_BOOKING';
    } else if (raw.includes('uq_staff_camp_user')) {
      message = 'This user is already assigned to the camp.';
      code = 'STAFF_ALREADY_ASSIGNED';
    } else if (raw.includes('uq_users_email') || raw.includes('uq_users_phone')) {
      message = 'Email or phone is already registered.';
      code = 'USER_EXISTS';
    }
  }

  res.status(databaseOffline ? 503 : status).json({
    ok: false,
    error: databaseOffline
      ? 'MySQL is offline. This action requires a live database; no local fallback is available.'
      : message,
    code: databaseOffline ? 'DB_OFFLINE' : code,
    requestId: _req.id,
    details: databaseOffline
      ? { hint: 'Start/check the connected MySQL host and verify DB credentials. No demo fallback is enabled.' }
      : error.details || null,
  });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════════════════════════╗');
  console.log('  ║  CHSC · Community Health Screening Camp Scheduler            ║');
  console.log('  ║  CMRIT Bengaluru · ISE Mini Project                          ║');
  console.log('  ╚══════════════════════════════════════════════════════════════╝');
  console.log(`  API        : http://localhost:${PORT}/api/health`);
  console.log(`  Socket.io  : ws://localhost:${PORT}`);
  console.log(`  Frontend   : ${FRONTEND_ORIGIN}`);
  console.log('  Data mode  : LIVE ONLY · demo endpoints and fallback removed');
  console.log(`  DB target  : ${process.env.DB_USER || 'root'}@${process.env.DB_HOST || '127.0.0.1'}:${process.env.DB_PORT || 3306}/${process.env.DB_NAME || 'community_health_scheduler'}`);
  console.log('');
  pool
    .query('SELECT 1')
    .then(() => console.log('  ✓ MySQL pool connected. Live API is ready.'))
    .catch((error) => {
      console.error(`  ✖ MySQL not reachable (${error.code || error.message}). No demo fallback is available.`);
      console.error('    Check the database host/credentials; the API will return real errors.');
    });
  });
}

process.on('SIGINT', async () => {
  console.log('\n[CHSC] Shutting down gracefully...');
  server.close(async () => {
    try {
      await pool.end();
    } finally {
      process.exit(0);
    }
  });
});

process.on('unhandledRejection', (reason) => {
  console.warn('[CHSC unhandled rejection]', String(reason && reason.message ? reason.message : reason).slice(0, 300));
});

module.exports = {
  app,
  server,
  pool,
  io,
  buildSlotPlan,
  buildCapacityAdvisor,
  loadCampBundle,
  loadCampCollection,
  publicSlot,
  publicBooking,
  remindersEngine,
  runHoldExpirySweep,
  bookingHoldMinutes: BOOKING_HOLD_MINUTES,
  promotionHoldMinutes: PROMOTION_HOLD_MINUTES,
  providers,
  limiters,
  queueDevicePush,
  pushTargetUrl,
  providerMeta,
  insertNotification,
  insertInAppNotification,
};
