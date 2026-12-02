SET LOCAL search_path TO night,pg_catalog;

-- Keep historical channel and route IDs, but release the active LINE identity.
ALTER TABLE channel_route ADD COLUMN disconnected_at timestamptz;
ALTER TABLE channel ADD COLUMN disconnected_at timestamptz;
ALTER TABLE channel_route DROP CONSTRAINT channel_route_messaging_id_key;
CREATE UNIQUE INDEX channel_route_active_messaging_id ON channel_route(messaging_id)
  WHERE disconnected_at IS NULL AND messaging_id IS NOT NULL;
DROP INDEX line_module_destination;
CREATE UNIQUE INDEX line_module_destination ON channel_route(module_channel_id,module_bot_id)
  WHERE disconnected_at IS NULL AND module_channel_id IS NOT NULL;
ALTER TABLE channel DROP CONSTRAINT channel_bot_user_id_key;
CREATE UNIQUE INDEX channel_active_bot_id ON channel(bot_user_id) WHERE disconnected_at IS NULL;
ALTER TABLE channel ADD CONSTRAINT channel_disconnected_inactive
  CHECK (disconnected_at IS NULL OR (stopped AND credentials IS NULL AND checks='{}'::jsonb));
