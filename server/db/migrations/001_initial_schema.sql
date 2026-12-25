-- PostgreSQL schema for Taxi 24/7 Nytva MVP.
-- Apply with a migration runner; do not run manually against production without backup.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE account_role AS ENUM ('PASSENGER', 'DRIVER', 'ADMIN');
CREATE TYPE order_status AS ENUM (
  'SEARCHING', 'ASSIGNED', 'DRIVER_ARRIVED', 'IN_PROGRESS',
  'COMPLETED', 'CANCELLED', 'EXPIRED'
);
CREATE TYPE payment_method AS ENUM ('CASH', 'SBP');
CREATE TYPE payment_status AS ENUM ('PENDING', 'CONFIRMED', 'DISPUTED');

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164 TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  role account_role NOT NULL,
  rating NUMERIC(3,2) NOT NULL DEFAULT 5.00 CHECK (rating BETWEEN 0 AND 5),
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE driver_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  is_on_line BOOLEAN NOT NULL DEFAULT FALSE,
  do_not_disturb BOOLEAN NOT NULL DEFAULT FALSE,
  car_make TEXT NOT NULL DEFAULT '',
  car_model TEXT NOT NULL DEFAULT '',
  car_color TEXT NOT NULL DEFAULT '',
  car_plate TEXT NOT NULL DEFAULT '',
  car_photo_url TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (NOT do_not_disturb OR is_on_line)
);

CREATE TABLE ride_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  passenger_id UUID NOT NULL REFERENCES users(id),
  driver_id UUID REFERENCES users(id),
  pickup_address TEXT NOT NULL,
  destination_address TEXT NOT NULL,
  scheduled_for TIMESTAMPTZ,
  is_preorder BOOLEAN NOT NULL DEFAULT FALSE,
  price_rub INTEGER CHECK (price_rub IS NULL OR price_rub >= 0),
  payment_method payment_method NOT NULL,
  status order_status NOT NULL DEFAULT 'SEARCHING',
  cancellation_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  assigned_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((is_preorder AND scheduled_for IS NOT NULL) OR (NOT is_preorder))
);

CREATE INDEX ride_orders_passenger_created_idx ON ride_orders(passenger_id, created_at DESC);
CREATE INDEX ride_orders_driver_created_idx ON ride_orders(driver_id, created_at DESC);
CREATE INDEX ride_orders_dispatch_idx ON ride_orders(status, created_at) WHERE status = 'SEARCHING';

-- One offer per driver/order. expires_at is set to 20 seconds after dispatch.
CREATE TABLE driver_order_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES ride_orders(id) ON DELETE CASCADE,
  driver_id UUID NOT NULL REFERENCES users(id),
  offered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  response TEXT CHECK (response IN ('ACCEPTED', 'DECLINED', 'EXPIRED')),
  UNIQUE(order_id, driver_id),
  CHECK (expires_at > offered_at)
);
CREATE INDEX driver_offers_expiry_idx ON driver_order_offers(expires_at) WHERE responded_at IS NULL;

CREATE TABLE ride_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES ride_orders(id),
  method payment_method NOT NULL,
  status payment_status NOT NULL DEFAULT 'PENDING',
  amount_rub INTEGER NOT NULL CHECK (amount_rub >= 0),
  confirmed_by UUID REFERENCES users(id),
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ride_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES ride_orders(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ride_messages_order_created_idx ON ride_messages(order_id, created_at);

CREATE TABLE driver_chat_rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_type TEXT NOT NULL CHECK (room_type IN ('GENERAL', 'DIRECT')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE driver_chat_members (
  room_id UUID NOT NULL REFERENCES driver_chat_rooms(id) ON DELETE CASCADE,
  driver_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(room_id, driver_id)
);
CREATE TABLE driver_chat_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id UUID NOT NULL REFERENCES driver_chat_rooms(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX driver_chat_messages_room_created_idx ON driver_chat_messages(room_id, created_at);

CREATE TABLE passenger_penalties (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  passenger_id UUID NOT NULL REFERENCES users(id),
  order_id UUID NOT NULL REFERENCES ride_orders(id),
  reason TEXT NOT NULL,
  rating_delta NUMERIC(3,2) NOT NULL DEFAULT 0,
  restriction_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- IMPORTANT dispatch transaction contract:
-- 1) Lock the SEARCHING ride_orders row FOR UPDATE.
-- 2) Verify the driver's profile is_on_line=true and do_not_disturb=false.
-- 3) Verify this driver's offer exists and has not expired.
-- 4) Assign driver_id and change status to ASSIGNED in the same transaction.
-- 5) Only the first transaction may change SEARCHING -> ASSIGNED.
-- Never implement "first accept wins" as a client-only check.
