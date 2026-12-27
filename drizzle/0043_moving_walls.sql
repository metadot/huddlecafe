-- Every room with a plain wall gets a moving wallpaper in a colour of its own.
-- One of the five coloured patterns, every slider where it starts, and last the
-- Colour setting: 1 to 359 degrees round the wheel (src/lib/wallpapers.ts).
UPDATE `offices` SET `wallpaper` = 'motion:'
  || CASE (random() & 0x7fffffff) % 5 WHEN 0 THEN 'tide' WHEN 1 THEN 'ember' WHEN 2 THEN 'moss' WHEN 3 THEN 'plum' ELSE 'shore' END
  || ':10.20.50.0.100.3.100.0.0.0.' || (1 + (random() & 0x7fffffff) % 359)
WHERE `wallpaper` IS NULL;
