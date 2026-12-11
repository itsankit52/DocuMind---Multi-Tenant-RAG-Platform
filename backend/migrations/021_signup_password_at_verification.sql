-- Migration 021: the password is chosen when the verification link is used (audit SEC-02).
--
-- Until now each pending sign-up stored the password hash of whoever submitted the form, and the
-- link that was clicked decided the account password. A sign-up request proves nothing about the
-- mailbox, so an attacker could register victim@corp.com with their own password and wait for
-- the victim to click the (indistinguishable) confirmation email: pre-registration takeover.
--
-- From now on POST /api/auth/register stores no password, and POST /api/auth/verify-email takes
-- the password together with the token. The column is kept (nullable) so a rollback to the
-- previous API image only needs this column to accept values again; it is no longer written.
-- Hashes stored by pending sign-ups are removed: they would never be used again.
--
-- ORDER: apply before deploying the API code that omits password_hash on insert.
-- Safe to re-run.

ALTER TABLE email_verifications ALTER COLUMN password_hash DROP NOT NULL;

UPDATE email_verifications SET password_hash = NULL WHERE password_hash IS NOT NULL;
