-- Development data only, once per database: the second development login
-- (Alex) became a seeded admin after many dev databases were seeded with Alex
-- as an ordinary member. Promote that seeded membership here, once, so a later
-- deliberate demotion survives re-seeding. Matches nothing outside the seeded
-- dev workspace, and only a tenant can be an admin.
UPDATE `workspace_members` SET `role` = 'admin'
WHERE `workspace_id` = 'dev-workspace'
  AND `role` = 'user'
  AND `tenancy` = 'tenant'
  AND `user_id` IN (SELECT `id` FROM `users` WHERE `email` = 'alex@dropin.local');
