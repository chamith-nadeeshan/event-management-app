# Event photo platform — web

Next.js app: organizer sign-up/login and dashboard, the guest event page
(`/e/<code>`: join, upload photos), the gallery API used by the mobile app, and
the Free-plan deletion job. Database: Supabase. Photo storage: Cloudflare R2.

```bash
npm install
npm run dev     # development server, http://localhost:3000
npm run build   # production build
npm run lint    # ESLint
```

## Setup

1. **Database.** Run every file in `supabase/migrations/` in filename order in
   the Supabase **SQL Editor** (or `supabase link` then `supabase db push`
   from this folder). Each file depends on the ones before it.
2. **Environment.** Copy `.env.example` to `.env.local` and fill it in. On
   Vercel add the same variables under *Settings → Environment Variables*, set
   `NEXT_PUBLIC_SITE_URL` to the site's address, and redeploy (the
   `NEXT_PUBLIC_` values are built into the site).
3. **R2 bucket CORS** (guest browsers upload straight to R2). Every address the
   site runs on must be listed:

   ```json
   [
     {
       "AllowedOrigins": ["https://your-site.vercel.app", "http://localhost:3000"],
       "AllowedMethods": ["PUT", "GET"],
       "AllowedHeaders": ["content-type"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
4. **Supabase → Authentication → URL Configuration.** Site URL = the site's
   address; add `<site>/**` to Redirect URLs, so confirmation emails link to it.

`vercel.json` runs `/api/cron/retention` daily (Free-plan photo deletion); it
needs `CRON_SECRET`.
