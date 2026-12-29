# RiderFlow website

The first page with a small 3D city, a login and "Try the demo". It is an app of its own: it only talks to the backend over HTTP.

## Run it

The backend must be running first (`npm run dev` in the repo root). Then, in a second PowerShell window:

```powershell
cd web
Copy-Item .env.example .env    # once
npm install                    # once
npm run dev                    # http://localhost:5173
```

| Command | What it does |
|---|---|
| `npm run dev` | Runs the site and shows each change at once |
| `npm run build` | Makes the release files in `dist/`. Stops if `VITE_API_URL` is missing |
| `npm run preview` | Shows that release at http://localhost:4173 |
| `npm run typecheck` / `npm test` | Checks the types / clicks through login and demo with a pretend backend |
| `npm run stills` | Makes the still pictures again. Needed after changing colours or models; `npm run dev` must be running |
| `npm run screenshots -- <folder>` | Pictures of the first page in several sizes; `npm run dev` must be running |
| `npm run fps` | Measures the frame rate; `npm run preview` must be running |

The last three use the Edge browser that is part of Windows.

## Where to change what

| I want to change | File |
|---|---|
| Colours, fonts, spacing | `src/theme.css`, then `npm run stills` |
| Words of the story | `src/home/Story.tsx` |
| The three facts | `src/home/UnderTheHood.tsx` (only numbers from the root README) |
| What stands where in the city | `src/scene/cityPlan.ts` |
| The road | `src/scene/path.ts` |
| When things happen while scrolling | `src/scene/story.ts` |
| Camera positions | `src/scene/shots.ts` |

## How it works

- **Text first.** The page shows words, buttons and a still picture. Then `CityStage` downloads the 3D as a separate file and fades it in. Without WebGL, with reduced motion, or if the 3D fails, the still pictures stay, one per step.
- **Scrolling.** `useScrollProgress` turns the scroll position into a number: 0 hero, 1 Order, 2 Cook, 3 Ride, 4 Delivered. Each frame, the 3D scene reads it and places the rider, the route and the camera.
- **Models** are lists of boxes, balls and tubes (`parts.ts`), glued into one shape because that draws faster. Nothing was downloaded.
- **Nothing is drawn** while the city is off screen or the tab is hidden.
- **Demo.** `GET /health` is repeated until the server is awake, because that is harmless. `POST /api/demo/session` is sent only once, because each call can use up a demo.

## Security

- Everything in this folder is public, also every `VITE_` setting. Never put a secret here.
- Tokens are in `sessionStorage`: only for this tab, gone when it closes. Any script on the page could read them, so the site loads none from other addresses.
- Tokens are sent only in the `Authorization` header, never in an address, and never logged.
- `RequireRole` only guides the visitor. The backend checks every request.

Fonts: Baloo 2 and Figtree, both under the SIL Open Font License.
