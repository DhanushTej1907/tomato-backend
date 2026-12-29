// The list of pages. React Router shows the one that matches the address.
import { useEffect } from 'react';
import { Route, Routes, useLocation } from 'react-router';
import { Nav } from './components/Nav';
import { RequireRole } from './components/RequireRole';
import { Admin } from './pages/Admin';
import { Customer } from './pages/Customer';
import { Home } from './pages/Home';
import { Login } from './pages/Login';
import { NotFound } from './pages/NotFound';
import { Restaurant } from './pages/Restaurant';
import { Rider } from './pages/Rider';

export function App() {
  useScrollToTarget();
  return (
    <>
      <a
        href="#main"
        className="fixed top-3 left-3 z-50 -translate-y-24 rounded-full bg-milk px-5 py-3 font-bold shadow-soft focus:translate-y-0"
      >
        Skip to content
      </a>
      <Nav />
      <main id="main" tabIndex={-1} className="outline-none">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/login" element={<Login />} />
          <Route path="/customer" element={<RequireRole role="customer"><Customer /></RequireRole>} />
          <Route path="/restaurant" element={<RequireRole role="restaurant"><Restaurant /></RequireRole>} />
          <Route path="/rider" element={<RequireRole role="rider"><Rider /></RequireRole>} />
          <Route path="/admin" element={<RequireRole role="admin"><Admin /></RequireRole>} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
    </>
  );
}

/** Pages change without a reload, so the browser neither goes to the top nor to a #target by itself. */
function useScrollToTarget() {
  const { pathname, hash, key } = useLocation();
  useEffect(() => {
    const target = hash ? document.getElementById(hash.slice(1)) : null;
    if (target) target.scrollIntoView();
    else window.scrollTo({ top: 0, behavior: 'instant' });
  }, [pathname, hash, key]);
}
