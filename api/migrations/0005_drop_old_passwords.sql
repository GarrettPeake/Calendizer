-- Passwords live in "account" now (0004). The columns stay, NOT NULL, as empty strings:
-- rebuilding `users` would mean rebuilding every table that references it.
update users set "password_hash" = '', "password_salt" = '';
