// The only place that reads the site's settings. All of them are public: see .env.example.
export const API_URL = (import.meta.env.VITE_API_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
export const GITHUB_URL = 'https://github.com/DhanushTej1907/tomato-backend';
