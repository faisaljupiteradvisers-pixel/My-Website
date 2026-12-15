// Public browser config. The anon key is meant to be public: Row Level Security
// in Supabase decides what each logged-in user can read or write.
export const SUPABASE_URL = "https://wyggsdxplvduerqfeurq.supabase.co";
export const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind5Z2dzZHhwbHZkdWVycWZldXJxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTU2OTIwMTYsImV4cCI6MjExMTI2ODAxNn0.CsUojiMi46cJ1XRkFzN8Uwj9wzggRfTRTgax0RLUEB0";
export const APP_NAME = "FollowFK CRM";
export const DEFAULT_TZ = "Asia/Karachi";
// Paddle SANDBOX (test cards, no real money): only the admin's "Test checkout" button uses it.
// A client-side token and price id are public by design. Test payments never give a user access (see paddle-webhook).
export const PADDLE_TEST = { token: "test_31c9506eea63210cf862d715c09", priceId: "pri_01m9wcdvbw2xym1jhsqdq0wv46" };
export const VAPID_PUBLIC_KEY = "BB3tESTLGP1sFpPlJiBHyyLYACYeJK-1MSIxtTcERVrZdN8Dn-A0NY0FlPXMaLS393PEJXGckPhmE8Vh_hPM4bM";
