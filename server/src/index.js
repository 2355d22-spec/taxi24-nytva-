import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { createHmac, randomInt } from 'node:crypto';

const { Pool } = pg;
const app = express();
const port = Number(process.env.PORT || 8080);
const jwtSecret = process.env.JWT_SECRET || '';

if (jwtSecret.length < 32) {
  console.error('JWT_SECRET must contain at least 32 characters.');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required.');
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: true } : undefined });
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    const allowed = (process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!origin || allowed.includes(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed'));
  }
}));
app.use(express.json({ limit: '32kb' }));
app.use('/v1/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false }));

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const bad = (res, status, error) => res.status(status).json({ error });
const validUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ''));

async function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return bad(res, 401, 'AUTH_REQUIRED');
  try {
    const claims = jwt.verify(token, jwtSecret, { algorithms: ['HS256'], issuer: 'taxi247-nytva' });
    if (!validUuid(claims.sub) || !['PASSENGER', 'DRIVER', 'ADMIN'].includes(claims.role)) {
      return bad(res, 401, 'INVALID_TOKEN');
    }
    // Treat the database as the source of truth: a stale JWT must not preserve
    // a role after it changes, and blocked accounts must lose API access.
    const { rows } = await pool.query(
      'SELECT role,is_blocked FROM users WHERE id=$1',
      [claims.sub]
    );
    if (!rows[0]) return bad(res, 401, 'ACCOUNT_NOT_FOUND');
    if (rows[0].is_blocked) return bad(res, 403, 'ACCOUNT_BLOCKED');
    if (rows[0].role !== claims.role) return bad(res, 401, 'TOKEN_ROLE_MISMATCH');
    req.user = { id: claims.sub, role: rows[0].role };
    return next();
  } catch (error) {
    if (error?.name === 'JsonWebTokenError' || error?.name === 'TokenExpiredError' ||
        error?.name === 'NotBeforeError') return bad(res, 401, 'INVALID_TOKEN');
    return next(error);
  }
}
const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : bad(res, 403, 'FORBIDDEN');

async function ownedOrder(client, orderId, user) {
  const { rows } = await client.query(
    `SELECT * FROM ride_orders WHERE id=$1 AND (passenger_id=$2 OR driver_id=$2)`,
    [orderId, user.id]
  );
  return rows[0] || null;
}
function orderDto(row) {
  return {
    id: row.id, pickupAddress: row.pickup_address, destinationAddress: row.destination_address,
    status: row.status, priceRub: row.price_rub, paymentMethod: row.payment_method,
    scheduledFor: row.scheduled_for, driverId: row.driver_id, createdAt: row.created_at
  };
}

app.get('/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok', database: 'connected' });
}));

// SMS.RU-backed one-time-password authentication. Provider credentials stay server-side.
const otpPepper = process.env.OTP_PEPPER || jwtSecret;
const smsApiId = process.env.SMS_RU_API_ID || '';
const smsSender = process.env.SMS_RU_SENDER || '';
const normalizePhone = value => {
  const raw = String(value || '').trim();
  const digits = raw.replace(/[^0-9]/g, '');
  if (/^8[0-9]{10}$/.test(digits)) return '+7' + digits.slice(1);
  if (/^7[0-9]{10}$/.test(digits)) return '+' + digits;
  if (/^9[0-9]{9}$/.test(digits)) return '+7' + digits;
  return null;
};
const otpDigest = (phone, code) => createHmac('sha256', otpPepper).update(phone + ':' + code).digest('hex');
async function sendSmsRu(phone, message) {
  if (!smsApiId) throw new Error('SMS_PROVIDER_NOT_CONFIGURED');
  const form = new URLSearchParams({ api_id: smsApiId, to: phone.replace('+', ''), msg: message, json: '1' });
  if (smsSender) form.set('from', smsSender);
  const response = await fetch('https://sms.ru/sms/send', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form, signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error('SMS_PROVIDER_UNAVAILABLE');
  const data = await response.json();
  const recipient = data?.sms?.[phone.replace('+', '')];
  if (data?.status !== 'OK' || recipient?.status !== 'OK') {
    console.error('SMS.RU rejected OTP delivery', { status: data?.status, status_code: data?.status_code, recipient_code: recipient?.status_code });
    throw new Error('SMS_DELIVERY_FAILED');
  }
}
app.post('/v1/auth/otp/request', asyncRoute(async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const role = req.body?.role;
  if (!phone || !['PASSENGER', 'DRIVER'].includes(role)) return bad(res, 400, 'INVALID_PHONE_OR_ROLE');
  if (!smsApiId) return bad(res, 503, 'SMS_PROVIDER_NOT_CONFIGURED');
  const existing = await pool.query('SELECT id,role,is_blocked FROM users WHERE phone_e164=$1', [phone]);
  if (existing.rows[0]?.is_blocked) return bad(res, 403, 'ACCOUNT_BLOCKED');
  if (existing.rows[0] && existing.rows[0].role !== role) return bad(res, 403, 'ACCOUNT_ROLE_MISMATCH');
  if (!existing.rows[0] && role === 'DRIVER') return bad(res, 404, 'DRIVER_NOT_REGISTERED');
  const code = String(randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize OTP requests per phone so parallel requests cannot bypass
    // the 60-second resend delay or the five-per-hour cap.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [phone]);
    const recent = await client.query(
      'SELECT created_at FROM auth_otp_challenges WHERE phone_e164=$1 ORDER BY created_at DESC LIMIT 1', [phone]
    );
    if (recent.rows[0] && Date.now() - new Date(recent.rows[0].created_at).getTime() < 60000) {
      await client.query('ROLLBACK');
      return bad(res, 429, 'OTP_RESEND_TOO_SOON');
    }
    const hourly = await client.query(
      "SELECT count(*)::int AS count FROM auth_otp_challenges WHERE phone_e164=$1 AND created_at > now() - interval '1 hour'",
      [phone]
    );
    if (hourly.rows[0].count >= 5) {
      await client.query('ROLLBACK');
      return bad(res, 429, 'OTP_HOURLY_LIMIT');
    }
    await client.query('UPDATE auth_otp_challenges SET consumed_at=COALESCE(consumed_at,now()) WHERE phone_e164=$1 AND consumed_at IS NULL', [phone]);
    await client.query(
      'INSERT INTO auth_otp_challenges(phone_e164,code_hash,expires_at) VALUES($1,$2,$3)',
      [phone, otpDigest(phone, code), expiresAt]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
  try {
    await sendSmsRu(phone, 'Код входа в Такси 24/7 Нытва: ' + code + '. Действует 5 минут. Никому не сообщайте код.');
  } catch (error) {
    await pool.query('UPDATE auth_otp_challenges SET consumed_at=now() WHERE phone_e164=$1 AND consumed_at IS NULL', [phone]);
    if (error.message === 'SMS_PROVIDER_NOT_CONFIGURED') return bad(res, 503, error.message);
    console.error('OTP SMS send failed:', error.message);
    return bad(res, 502, error.message === 'SMS_DELIVERY_FAILED' ? 'SMS_DELIVERY_FAILED' : 'SMS_PROVIDER_UNAVAILABLE');
  }
  res.json({ ok: true, expiresInSeconds: 300, resendAfterSeconds: 60 });
}));
app.post('/v1/auth/otp/verify', asyncRoute(async (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const role = req.body?.role;
  const code = String(req.body?.code || '').trim();
  if (!phone || !['PASSENGER', 'DRIVER'].includes(role) || !/^\\d{6}$/.test(code)) {
    return bad(res, 400, 'INVALID_OTP_INPUT');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const challengeResult = await client.query(
      'SELECT * FROM auth_otp_challenges WHERE phone_e164=$1 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
      [phone]
    );
    const challenge = challengeResult.rows[0];
    if (!challenge || new Date(challenge.expires_at) <= new Date()) {
      await client.query('ROLLBACK'); return bad(res, 400, 'OTP_EXPIRED_OR_NOT_FOUND');
    }
    if (challenge.attempts >= 5) {
      await client.query('UPDATE auth_otp_challenges SET consumed_at=now() WHERE id=$1', [challenge.id]);
      await client.query('COMMIT'); return bad(res, 429, 'OTP_ATTEMPTS_EXCEEDED');
    }
    if (otpDigest(phone, code) !== challenge.code_hash) {
      await client.query('UPDATE auth_otp_challenges SET attempts=attempts+1 WHERE id=$1', [challenge.id]);
      await client.query('COMMIT'); return bad(res, 400, 'OTP_INVALID');
    }
    await client.query('UPDATE auth_otp_challenges SET consumed_at=now() WHERE id=$1', [challenge.id]);
    let userResult = await client.query('SELECT id,role,is_blocked FROM users WHERE phone_e164=$1 FOR UPDATE', [phone]);
    let user = userResult.rows[0];
    if (user?.is_blocked) { await client.query('COMMIT'); return bad(res, 403, 'ACCOUNT_BLOCKED'); }
    if (user && user.role !== role) { await client.query('COMMIT'); return bad(res, 403, 'ACCOUNT_ROLE_MISMATCH'); }
    if (!user && role === 'DRIVER') { await client.query('COMMIT'); return bad(res, 404, 'DRIVER_NOT_REGISTERED'); }
    if (!user) {
      userResult = await client.query(
        "INSERT INTO users(phone_e164,role) VALUES($1,'PASSENGER') RETURNING id,role,is_blocked", [phone]
      );
      user = userResult.rows[0];
    }
    await client.query('COMMIT');
    const token = jwt.sign({ sub: user.id, role: user.role }, jwtSecret, {
      algorithm: 'HS256', issuer: 'taxi247-nytva', expiresIn: '30d'
    });
    res.json({ token, tokenType: 'Bearer', expiresInSeconds: 2592000,
      user: { id: user.id, phone, role: user.role } });
  } catch (error) {
    await client.query('ROLLBACK'); throw error;
  } finally { client.release(); }
}));

app.get('/v1/me', auth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, phone_e164, display_name, role, rating FROM users WHERE id=$1 AND is_blocked=false',
    [req.user.id]
  );
  if (!rows[0]) return bad(res, 404, 'ACCOUNT_NOT_FOUND');
  res.json({ id: rows[0].id, phone: rows[0].phone_e164, displayName: rows[0].display_name, role: rows[0].role, rating: Number(rows[0].rating) });
}));

app.post('/v1/admin/passenger-penalties', auth, requireRole('ADMIN'), asyncRoute(async (req, res) => {
  const { passengerId, orderId, reason, ratingDelta, restrictionUntil } = req.body || {};
  if (!validUuid(passengerId) || !validUuid(orderId) ||
      typeof reason !== 'string' || !reason.trim() || reason.trim().length > 1000 ||
      typeof ratingDelta !== 'number' || !Number.isFinite(ratingDelta) ||
      ratingDelta > 0 || ratingDelta < -1 ||
      (restrictionUntil !== null && restrictionUntil !== undefined &&
       (typeof restrictionUntil !== 'string' || Number.isNaN(Date.parse(restrictionUntil)) ||
        Date.parse(restrictionUntil) <= Date.now()))) {
    return bad(res, 400, 'INVALID_PENALTY');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await client.query(
      "SELECT id FROM ride_orders WHERE id=$1 AND passenger_id=$2 AND status='CANCELLED' FOR UPDATE",
      [orderId, passengerId]
    );
    if (!order.rows[0]) {
      await client.query('ROLLBACK');
      return bad(res, 409, 'PENALTY_REQUIRES_CANCELLED_PASSENGER_ORDER');
    }
    const passenger = await client.query(
      "SELECT id FROM users WHERE id=$1 AND role='PASSENGER' AND is_blocked=false FOR UPDATE",
      [passengerId]
    );
    if (!passenger.rows[0]) {
      await client.query('ROLLBACK');
      return bad(res, 404, 'PASSENGER_NOT_FOUND');
    }
    const inserted = await client.query(
      `INSERT INTO passenger_penalties(passenger_id,order_id,reason,rating_delta,restriction_until)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id,passenger_id AS "passengerId",order_id AS "orderId",
         reason,rating_delta AS "ratingDelta",restriction_until AS "restrictionUntil",created_at AS "createdAt"`,
      [passengerId, orderId, reason.trim(), ratingDelta, restrictionUntil || null]
    );
    if (ratingDelta !== 0) {
      await client.query(
        'UPDATE users SET rating=GREATEST(0,LEAST(5,rating+$2)),updated_at=now() WHERE id=$1',
        [passengerId, ratingDelta]
      );
    }
    await client.query('COMMIT');
    res.status(201).json(inserted.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/v1/orders', auth, requireRole('PASSENGER'), asyncRoute(async (req, res) => {
  const { pickupAddress, destinationAddress, timing, scheduledFor, paymentMethod } = req.body || {};
  if (typeof pickupAddress !== 'string' || pickupAddress.trim().length < 3 || pickupAddress.length > 500 ||
      typeof destinationAddress !== 'string' || destinationAddress.trim().length < 3 || destinationAddress.length > 500 ||
      !['NOW', 'PREORDER'].includes(timing) || !['CASH', 'SBP'].includes(paymentMethod)) {
    return bad(res, 400, 'INVALID_ORDER');
  }
  const activeRestriction = await pool.query(
    'SELECT 1 FROM passenger_penalties WHERE passenger_id=$1 AND restriction_until>now() LIMIT 1',
    [req.user.id]
  );
  if (activeRestriction.rows[0]) return bad(res, 403, 'PASSENGER_ORDERING_RESTRICTED');
  let schedule = null;
  if (timing === 'PREORDER') {
    schedule = new Date(scheduledFor);
    if (!scheduledFor || Number.isNaN(schedule.getTime()) || schedule.getTime() < Date.now() + 10 * 60 * 1000) {
      return bad(res, 400, 'PREORDER_MUST_BE_AT_LEAST_10_MINUTES_AHEAD');
    }
  }
  const from = pickupAddress.trim().toLocaleLowerCase('ru-RU');
  const to = destinationAddress.trim().toLocaleLowerCase('ru-RU');
  const priceRub = from.includes('нытва') && to.includes('сергино') ? 1000 : null;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const created = await client.query(
      `INSERT INTO ride_orders
       (passenger_id,pickup_address,destination_address,scheduled_for,is_preorder,price_rub,payment_method)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [req.user.id, pickupAddress.trim(), destinationAddress.trim(), schedule, timing === 'PREORDER', priceRub, paymentMethod]
    );
    const order = created.rows[0];
    if (timing === 'NOW') {
      await client.query(
        `INSERT INTO driver_order_offers(order_id,driver_id,expires_at)
         SELECT $1, dp.user_id, now() + interval '20 seconds'
         FROM driver_profiles dp JOIN users u ON u.id=dp.user_id
         WHERE dp.is_on_line=true AND dp.do_not_disturb=false AND u.is_blocked=false
         ON CONFLICT(order_id,driver_id) DO NOTHING`,
        [order.id]
      );
    }
    await client.query('COMMIT');
    res.status(201).json({ ...orderDto(order), dispatchWindowSeconds: timing === 'NOW' ? 20 : null });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/v1/orders/:orderId', auth, asyncRoute(async (req, res) => {
  if (!validUuid(req.params.orderId)) return bad(res, 400, 'INVALID_ORDER_ID');
  const { rows } = await pool.query(
    'SELECT * FROM ride_orders WHERE id=$1 AND (passenger_id=$2 OR driver_id=$2)',
    [req.params.orderId, req.user.id]
  );
  if (!rows[0]) return bad(res, 404, 'ORDER_NOT_FOUND');
  res.json(orderDto(rows[0]));
}));

app.post('/v1/orders/:orderId/cancel', auth, asyncRoute(async (req, res) => {
  if (!validUuid(req.params.orderId)) return bad(res, 400, 'INVALID_ORDER_ID');
  const reason = String(req.body?.reason || '').slice(0, 500);
  const { rows } = await pool.query(
    `UPDATE ride_orders SET status='CANCELLED', cancellation_reason=$3, updated_at=now()
     WHERE id=$1 AND passenger_id=$2 AND status='SEARCHING' RETURNING *`,
    [req.params.orderId, req.user.id, reason]
  );
  if (!rows[0]) return bad(res, 409, 'ORDER_CANNOT_BE_CANCELLED');
  res.json(orderDto(rows[0]));
}));

app.put('/v1/driver/status', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const { isOnLine, doNotDisturb } = req.body || {};
  if (typeof isOnLine !== 'boolean' || typeof doNotDisturb !== 'boolean' || (doNotDisturb && !isOnLine)) {
    return bad(res, 400, 'INVALID_DRIVER_STATE');
  }
  const { rows } = await pool.query(
    `INSERT INTO driver_profiles(user_id,is_on_line,do_not_disturb)
     VALUES ($1,$2,$3)
     ON CONFLICT(user_id) DO UPDATE SET is_on_line=EXCLUDED.is_on_line,
       do_not_disturb=EXCLUDED.do_not_disturb, updated_at=now()
     RETURNING is_on_line,do_not_disturb`,
    [req.user.id, isOnLine, doNotDisturb]
  );
  res.json({ isOnLine: rows[0].is_on_line, doNotDisturb: rows[0].do_not_disturb });
}));

app.get('/v1/driver/profile', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.display_name AS "displayName", dp.car_make AS "carMake",
      dp.car_model AS "carModel", dp.car_color AS "carColor",
      dp.car_plate AS "carPlate", dp.car_photo_url AS "carPhotoUrl"
     FROM users u LEFT JOIN driver_profiles dp ON dp.user_id=u.id WHERE u.id=$1`,
    [req.user.id]
  );
  if (!rows[0]) return bad(res, 404, 'DRIVER_NOT_FOUND');
  res.json(rows[0]);
}));

app.put('/v1/driver/profile', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const { displayName, carMake, carModel, carColor, carPlate, carPhotoUrl } = req.body || {};
  const fields = [displayName, carMake, carModel, carColor, carPlate];
  if (fields.some((value, index) => typeof value !== 'string' || value.length > [100,80,80,50,20][index]) ||
      (carPhotoUrl !== null && carPhotoUrl !== undefined &&
       (typeof carPhotoUrl !== 'string' || carPhotoUrl.length > 1000 || !/^https:\/\//i.test(carPhotoUrl)))) {
    return bad(res, 400, 'INVALID_DRIVER_PROFILE');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE users SET display_name=$2,updated_at=now() WHERE id=$1', [req.user.id, displayName.trim()]);
    const { rows } = await client.query(
      `INSERT INTO driver_profiles(user_id,car_make,car_model,car_color,car_plate,car_photo_url)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT(user_id) DO UPDATE SET car_make=EXCLUDED.car_make,
         car_model=EXCLUDED.car_model,car_color=EXCLUDED.car_color,
         car_plate=EXCLUDED.car_plate,car_photo_url=EXCLUDED.car_photo_url,updated_at=now()
       RETURNING car_make AS "carMake",car_model AS "carModel",
         car_color AS "carColor",car_plate AS "carPlate",car_photo_url AS "carPhotoUrl"`,
      [req.user.id, carMake.trim(), carModel.trim(), carColor.trim(), carPlate.trim(), carPhotoUrl || null]
    );
    await client.query('COMMIT');
    res.json({ displayName: displayName.trim(), ...rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/v1/driver/offers', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id AS offer_id,o.expires_at,r.*
     FROM driver_order_offers o JOIN ride_orders r ON r.id=o.order_id
     WHERE o.driver_id=$1 AND o.responded_at IS NULL AND o.expires_at>now()
       AND r.status='SEARCHING'
     ORDER BY o.offered_at`,
    [req.user.id]
  );
  res.json({ offers: rows.map(row => ({ id: row.offer_id, order: orderDto(row), expiresAt: row.expires_at })) });
}));

app.post('/v1/driver/offers/:offerId/accept', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  if (!validUuid(req.params.offerId)) return bad(res, 400, 'INVALID_OFFER_ID');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const offerResult = await client.query('SELECT * FROM driver_order_offers WHERE id=$1 AND driver_id=$2 FOR UPDATE', [req.params.offerId, req.user.id]);
    const offer = offerResult.rows[0];
    if (!offer || offer.responded_at || new Date(offer.expires_at) <= new Date()) {
      await client.query('ROLLBACK');
      return bad(res, 409, 'OFFER_EXPIRED_OR_UNAVAILABLE');
    }
    const orderResult = await client.query('SELECT * FROM ride_orders WHERE id=$1 FOR UPDATE', [offer.order_id]);
    const order = orderResult.rows[0];
    const driverResult = await client.query('SELECT is_on_line,do_not_disturb FROM driver_profiles WHERE user_id=$1 FOR UPDATE', [req.user.id]);
    const driver = driverResult.rows[0];
    if (!order || order.status !== 'SEARCHING' || !driver?.is_on_line || driver.do_not_disturb) {
      await client.query('ROLLBACK');
      return bad(res, 409, 'ORDER_ALREADY_CLAIMED_OR_DRIVER_UNAVAILABLE');
    }
    const updated = await client.query(
      `UPDATE ride_orders SET driver_id=$2,status='ASSIGNED',assigned_at=now(),updated_at=now()
       WHERE id=$1 AND status='SEARCHING' RETURNING *`,
      [order.id, req.user.id]
    );
    if (!updated.rows[0]) {
      await client.query('ROLLBACK');
      return bad(res, 409, 'ORDER_ALREADY_CLAIMED');
    }
    await client.query("UPDATE driver_order_offers SET responded_at=now(),response=CASE WHEN id=$1 THEN 'ACCEPTED' ELSE 'EXPIRED' END WHERE order_id=$2 AND responded_at IS NULL", [offer.id, order.id]);
    await client.query('COMMIT');
    res.json(orderDto(updated.rows[0]));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/v1/driver/orders/:orderId/status', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  if (!validUuid(req.params.orderId)) return bad(res, 400, 'INVALID_ORDER_ID');
  const nextStatus = req.body?.status;
  const transitions = {
    ASSIGNED: 'DRIVER_ARRIVED',
    DRIVER_ARRIVED: 'IN_PROGRESS',
    IN_PROGRESS: 'COMPLETED'
  };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM ride_orders WHERE id=$1 AND driver_id=$2 FOR UPDATE',
      [req.params.orderId, req.user.id]
    );
    const order = rows[0];
    if (!order || transitions[order.status] !== nextStatus) {
      await client.query('ROLLBACK');
      return bad(res, 409, 'INVALID_ORDER_STATUS_TRANSITION');
    }
    const completedAt = nextStatus === 'COMPLETED';
    const updated = await client.query(
      `UPDATE ride_orders SET status=$2,completed_at=CASE WHEN $3 THEN now() ELSE completed_at END,
       updated_at=now() WHERE id=$1 RETURNING *`,
      [order.id, nextStatus, completedAt]
    );
    await client.query('COMMIT');
    res.json(orderDto(updated.rows[0]));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/v1/driver/orders/:orderId/payment', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const { method, amountRub } = req.body || {};
  if (!validUuid(req.params.orderId) || !['CASH', 'SBP'].includes(method) || !Number.isInteger(amountRub) || amountRub < 0) {
    return bad(res, 400, 'INVALID_PAYMENT');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM ride_orders WHERE id=$1 AND driver_id=$2 FOR UPDATE', [req.params.orderId, req.user.id]);
    const order = rows[0];
    if (!order || !['IN_PROGRESS', 'COMPLETED'].includes(order.status) || order.payment_method !== method ||
        (order.price_rub === null || order.price_rub !== amountRub)) {
      await client.query('ROLLBACK');
      return bad(res, 409, 'PAYMENT_DOES_NOT_MATCH_ORDER');
    }
    const result = await client.query(
      `INSERT INTO ride_payments(order_id,method,amount_rub,status,confirmed_by,confirmed_at)
       VALUES ($1,$2,$3,'CONFIRMED',$4,now())
       ON CONFLICT(order_id) DO UPDATE SET method=EXCLUDED.method,amount_rub=EXCLUDED.amount_rub,
         status='CONFIRMED',confirmed_by=EXCLUDED.confirmed_by,confirmed_at=now()
       RETURNING *`,
      [order.id, method, amountRub, req.user.id]
    );
    await client.query('COMMIT');
    res.json({ orderId: order.id, method: result.rows[0].method, amountRub: result.rows[0].amount_rub, status: result.rows[0].status });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));


async function ensureGeneralDriverRoom(client) {
  // Serialize room bootstrap so parallel first-time requests cannot create duplicates.
  await client.query("SELECT pg_advisory_xact_lock(hashtext('taxi247-driver-general-room'))");
  let result = await client.query("SELECT id FROM driver_chat_rooms WHERE room_type='GENERAL' ORDER BY created_at LIMIT 1");
  let roomId = result.rows[0]?.id;
  if (!roomId) {
    result = await client.query("INSERT INTO driver_chat_rooms(room_type) VALUES ('GENERAL') RETURNING id");
    roomId = result.rows[0].id;
  }
  await client.query(
    `INSERT INTO driver_chat_members(room_id,driver_id)
     SELECT $1,u.id FROM users u WHERE u.role='DRIVER' AND u.is_blocked=false
     ON CONFLICT(room_id,driver_id) DO NOTHING`,
    [roomId]
  );
  return roomId;
}

app.get('/v1/driver/chats', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const generalRoomId = await ensureGeneralDriverRoom(client);
    await client.query(
      'INSERT INTO driver_chat_members(room_id,driver_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [generalRoomId, req.user.id]
    );
    const { rows } = await client.query(
      `SELECT r.id,r.room_type AS "roomType",r.created_at AS "createdAt",
        (SELECT u.display_name FROM driver_chat_members m JOIN users u ON u.id=m.driver_id
         WHERE m.room_id=r.id AND m.driver_id<>$1 LIMIT 1) AS "otherDriverName",
        (SELECT body FROM driver_chat_messages msg WHERE msg.room_id=r.id
         ORDER BY msg.created_at DESC LIMIT 1) AS "lastMessage",
        (SELECT created_at FROM driver_chat_messages msg WHERE msg.room_id=r.id
         ORDER BY msg.created_at DESC LIMIT 1) AS "lastMessageAt"
       FROM driver_chat_rooms r JOIN driver_chat_members mine ON mine.room_id=r.id
       WHERE mine.driver_id=$1 ORDER BY COALESCE(
         (SELECT MAX(created_at) FROM driver_chat_messages msg WHERE msg.room_id=r.id),r.created_at
       ) DESC LIMIT 100`,
      [req.user.id]
    );
    await client.query('COMMIT');
    res.json({ chats: rows, generalRoomId });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.post('/v1/driver/chats/direct', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const otherDriverId = req.body?.driverId;
  if (!validUuid(otherDriverId) || otherDriverId === req.user.id) return bad(res, 400, 'INVALID_DRIVER_ID');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const other = await client.query(
      "SELECT id FROM users WHERE id=$1 AND role='DRIVER' AND is_blocked=false",
      [otherDriverId]
    );
    if (!other.rows[0]) {
      await client.query('ROLLBACK');
      return bad(res, 404, 'DRIVER_NOT_FOUND');
    }
    const pair = [req.user.id, otherDriverId].sort();
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`taxi247-driver-direct:${pair.join(':')}`]);
    let room = await client.query(
      `SELECT r.id FROM driver_chat_rooms r
       JOIN driver_chat_members a ON a.room_id=r.id AND a.driver_id=$1
       JOIN driver_chat_members b ON b.room_id=r.id AND b.driver_id=$2
       WHERE r.room_type='DIRECT'
         AND (SELECT count(*) FROM driver_chat_members x WHERE x.room_id=r.id)=2
       LIMIT 1`,
      pair
    );
    let roomId = room.rows[0]?.id;
    if (!roomId) {
      room = await client.query("INSERT INTO driver_chat_rooms(room_type) VALUES ('DIRECT') RETURNING id");
      roomId = room.rows[0].id;
      await client.query(
        'INSERT INTO driver_chat_members(room_id,driver_id) VALUES ($1,$2),($1,$3)',
        [roomId, pair[0], pair[1]]
      );
    }
    await client.query('COMMIT');
    res.status(201).json({ roomId, roomType: 'DIRECT' });
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}));

app.get('/v1/driver/chats/:roomId/messages', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  if (!validUuid(req.params.roomId)) return bad(res, 400, 'INVALID_CHAT_ID');
  const membership = await pool.query(
    'SELECT 1 FROM driver_chat_members WHERE room_id=$1 AND driver_id=$2',
    [req.params.roomId, req.user.id]
  );
  if (!membership.rows[0]) return bad(res, 404, 'CHAT_NOT_FOUND');
  const { rows } = await pool.query(
    `SELECT m.id,m.sender_id AS "senderId",u.display_name AS "senderName",
      m.body,m.created_at AS "createdAt"
     FROM driver_chat_messages m JOIN users u ON u.id=m.sender_id
     WHERE m.room_id=$1 ORDER BY m.created_at DESC LIMIT 200`,
    [req.params.roomId]
  );
  res.json({ messages: rows.reverse() });
}));

app.post('/v1/driver/chats/:roomId/messages', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  if (!validUuid(req.params.roomId)) return bad(res, 400, 'INVALID_CHAT_ID');
  const body = String(req.body?.body || '').trim();
  if (!body || body.length > 4000) return bad(res, 400, 'INVALID_MESSAGE');
  const { rows } = await pool.query(
    `INSERT INTO driver_chat_messages(room_id,sender_id,body)
     SELECT $1,$2,$3 WHERE EXISTS(
       SELECT 1 FROM driver_chat_members WHERE room_id=$1 AND driver_id=$2
     )
     RETURNING id,room_id AS "roomId",sender_id AS "senderId",body,created_at AS "createdAt"`,
    [req.params.roomId, req.user.id, body]
  );
  if (!rows[0]) return bad(res, 404, 'CHAT_NOT_FOUND');
  res.status(201).json(rows[0]);
}));

app.get('/v1/driver/me/statistics', auth, requireRole('DRIVER'), asyncRoute(async (req, res) => {
  const from = req.query.from;
  const to = req.query.to;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) || from > to) {
    return bad(res, 400, 'INVALID_DATE_RANGE');
  }
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS completed_rides,
       COALESCE(SUM(p.amount_rub),0)::int AS total_rub,
       COALESCE(SUM(p.amount_rub) FILTER (WHERE p.method='CASH'),0)::int AS cash_rub,
       COALESCE(SUM(p.amount_rub) FILTER (WHERE p.method='SBP'),0)::int AS sbp_rub
     FROM ride_orders r JOIN ride_payments p ON p.order_id=r.id AND p.status='CONFIRMED'
     WHERE r.driver_id=$1 AND r.status='COMPLETED'
       AND r.completed_at >= $2::date AND r.completed_at < ($3::date + interval '1 day')`,
    [req.user.id, from, to]
  );
  const row = rows[0];
  res.json({ completedRides: row.completed_rides, totalRub: row.total_rub, cashRub: row.cash_rub, sbpRub: row.sbp_rub });
}));

app.get('/v1/orders/:orderId/messages', auth, asyncRoute(async (req, res) => {
  if (!validUuid(req.params.orderId)) return bad(res, 400, 'INVALID_ORDER_ID');
  const client = await pool.connect();
  try {
    if (!await ownedOrder(client, req.params.orderId, req.user)) return bad(res, 404, 'ORDER_NOT_FOUND');
    const { rows } = await client.query(
      `SELECT id,sender_id AS "senderId",body,created_at AS "createdAt"
       FROM ride_messages WHERE order_id=$1 ORDER BY created_at ASC LIMIT 200`,
      [req.params.orderId]
    );
    res.json({ messages: rows });
  } finally { client.release(); }
}));

app.post('/v1/orders/:orderId/messages', auth, asyncRoute(async (req, res) => {
  if (!validUuid(req.params.orderId)) return bad(res, 400, 'INVALID_ORDER_ID');
  const body = String(req.body?.body || '').trim();
  if (!body || body.length > 4000) return bad(res, 400, 'INVALID_MESSAGE');
  const client = await pool.connect();
  try {
    if (!await ownedOrder(client, req.params.orderId, req.user)) return bad(res, 403, 'NOT_A_RIDE_PARTICIPANT');
    const { rows } = await client.query(
      'INSERT INTO ride_messages(order_id,sender_id,body) VALUES ($1,$2,$3) RETURNING id,sender_id AS "senderId",body,created_at AS "createdAt"',
      [req.params.orderId, req.user.id, body]
    );
    res.status(201).json(rows[0]);
  } finally { client.release(); }
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
});

const server = app.listen(port, () => console.log(`Taxi 24/7 Nytva API listening on :${port}`));
async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
