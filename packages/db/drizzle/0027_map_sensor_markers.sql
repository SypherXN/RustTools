CREATE TABLE `map_sensor_markers` (
  `id` text PRIMARY KEY NOT NULL,
  `server_id` text NOT NULL,
  `kind` text NOT NULL,
  `label` text NOT NULL,
  `x` real NOT NULL,
  `y` real NOT NULL,
  `radius_meters` real NOT NULL,
  `alarm_entity_db_id` text,
  `created_by` text NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`server_id`) REFERENCES `rust_servers`(`id`) ON UPDATE no action ON DELETE cascade,
  FOREIGN KEY (`alarm_entity_db_id`) REFERENCES `rust_entities`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `map_sensor_markers_server_idx` ON `map_sensor_markers` (`server_id`);
