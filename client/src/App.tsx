import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { HostRoom } from './pages/HostRoom.tsx';
import { HostSetup } from './pages/HostSetup.tsx';
import { JoinRoom } from './pages/JoinRoom.tsx';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<HostSetup />} />
        <Route path="/host/:roomCode" element={<HostRoom />} />
        <Route path="/join/:roomCode" element={<JoinRoom />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </BrowserRouter>
  );
}

function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center p-6 text-center">
      <div>
        <p className="font-display text-6xl font-extrabold text-coral">404</p>
        <p className="mt-2 text-cream/70">That page isn’t on the card.</p>
        <Link to="/" className="btn btn-primary mt-6">Back to start</Link>
      </div>
    </main>
  );
}
