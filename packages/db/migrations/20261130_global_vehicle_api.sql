-- One credential set powers vehicle lookup for every current and future website.
-- Prefer the most completely configured legacy site when seeding the global row.

CREATE TABLE IF NOT EXISTS `platform_settings` (
  `id` VARCHAR(36) NOT NULL PRIMARY KEY,
  `vehicle_api` JSON NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

INSERT INTO `platform_settings` (`id`, `vehicle_api`)
SELECT 'global', `vehicle_api`
FROM `booking_settings`
WHERE `vehicle_api` IS NOT NULL
ORDER BY
  (
    (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`vehicle_api`, '$.plateToVinToken')), '') <> '') +
    (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`vehicle_api`, '$.carApiToken')), '') <> '') +
    (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`vehicle_api`, '$.carApiSecret')), '') <> '')
  ) DESC
LIMIT 1
ON DUPLICATE KEY UPDATE
  `vehicle_api` = COALESCE(`platform_settings`.`vehicle_api`, VALUES(`vehicle_api`));

INSERT IGNORE INTO `platform_settings` (`id`, `vehicle_api`) VALUES ('global', NULL);
