SPENZIT - NETLIFY + SUPABASE SETUP

A. Database (Supabase)
  1. supabase.com > New project.
  2. SQL Editor > New query > paste all of supabase/schema.sql > Run.
     (Ran the earlier version already? Run this one too. It removes the money and partner data.)
  3. Copy the Project URL and the PUBLISHABLE key (Project Settings > API Keys).

B. Website
  4. Put those two values in stock/config.js. Never use the secret / service_role key.
  5. netlify.com > Add new project > deploy manually, and drop in this whole folder
     (or push it to GitHub and connect the repository; no build command, publish directory ".").
  6. Open your-site.netlify.app/stock/

DAILY USE
  Products: add each product once (or paste many at once).
  Record stock: choose what happened, tap the products, Save.
  Overview: warehouse stock, Jumia sends and returns, outside sales, damaged.
  Alerts: any product with 5 or fewer left is flagged in red on every screen.
  History: search, undo a mistake, download for Excel.

NOTE ON ACCESS
  There is no login, as requested. The publishable key is visible in the page, so anyone who
  finds the site can read and add records, even by calling Supabase directly. A password on the
  website alone would not stop that; closing it needs a sign-in (Supabase Auth).
