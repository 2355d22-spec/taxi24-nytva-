# Такси 24/7 Нытва — API

Node.js 20 + Express + PostgreSQL service. This is the first server implementation, not a deployed production service.

## Local start

1. Copy `.env.example` to `.env` and set a random `JWT_SECRET` with at least 32 characters.
2. Set `POSTGRES_PASSWORD` and `JWT_SECRET` in your shell or compose environment.
3. Run `docker compose up --build` from this directory.
4. Check `http://localhost:8080/health`.

The database container applies SQL files from `db/migrations` only when its data volume is first initialized. Back up data before changing or re-running migrations.

## SMS authentication setup

The API uses SMS.RU `sms/send`. Configure `SMS_RU_API_ID` on the server (and `SMS_RU_SENDER` only if the sender name is approved). The migration is included in `docker-entrypoint-initdb.d` for a brand-new database volume. If your PostgreSQL volume already exists, apply it once with `docker compose exec -T db psql -U taxi -d taxi247 < db/migrations/002_sms_auth.sql`. Set a separate random `OTP_PEPPER` where possible. The server normalizes Russian numbers to E.164, expires codes after 5 minutes, limits resend to once per 60 seconds and attempts to five, hashes codes, and issues a 30-day JWT after verification. New passenger accounts are created on first successful verification; driver accounts must be pre-created by an administrator. SMS delivery costs are charged by SMS.RU. Never commit credentials.

## Authentication integration

The API validates HS256 access tokens with issuer `taxi247-nytva`. Expected claims: `sub` (user UUID), `role` (`PASSENGER`, `DRIVER`, or `ADMIN`), `iss` (`taxi247-nytva`). There is deliberately no hard-coded OTP or development login. OTP login is implemented but requires SMS.RU credentials and the `002_sms_auth.sql` migration to be applied in the deployed database. Never put a signing secret in either Android APK.

## Implemented in this increment

- Health check and PostgreSQL connectivity.
- Database-backed authentication checks on every protected request: current role is revalidated and blocked accounts are denied.
- Driver profile read/update endpoints for display name and vehicle details.
- Passenger order creation, server-side fixed price for Nytva → Sergino, and preorder validation.
- Simultaneous 20-second offers to all eligible drivers.
- Driver line / do-not-disturb state and active offers.
- Transaction-locked first-driver-wins offer acceptance.
- Driver payment confirmation and date-range earnings statistics.
- Participant-restricted passenger/driver order messages.
- Driver shared group chat and private one-to-one chats, with server-side membership checks and duplicate direct-room prevention.
- Admin penalty endpoint for cancelled passenger orders: rating adjustment and optional temporary restriction; active restrictions are enforced when creating new orders.

## Not implemented yet

Driver/admin account onboarding, admin dashboard and automated moderation workflows, push notifications, and deployment/monitoring/backups. Do not use for real passenger bookings or money collection until these are completed and security-reviewed.
