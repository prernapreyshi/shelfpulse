import { useEffect, useState } from "react";
import { Navigate, Route, Routes, useNavigate } from "react-router-dom";
import { api } from "./api.js";

function AuthPage({ onAuthenticated }) {
  const [mode, setMode] = useState("login");
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await api(`/auth/${mode === "register" ? "register" : "login"}`, {
        method: "POST",
        body: JSON.stringify(form)
      });
      onAuthenticated(await api("/auth/me"));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-layout">
      <section className="intro">
        <p className="eyebrow">A calmer way to care for your shelves</p>
        <h1>Shelf<span>Pulse</span></h1>
        <p>Know what is on your shelf, and what needs your attention next.</p>
      </section>
      <form className="card auth-card" onSubmit={submit}>
        <p className="eyebrow">{mode === "login" ? "Welcome back" : "Get started"}</p>
        <h2>{mode === "login" ? "Sign in to your shop" : "Create your owner account"}</h2>
        {mode === "register" && (
          <label>
            Your name
            <input required maxLength="100" autoComplete="name" value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })} />
          </label>
        )}
        <label>
          Email
          <input required type="email" autoComplete="email" value={form.email}
            onChange={(event) => setForm({ ...form, email: event.target.value })} />
        </label>
        <label>
          Password
          <input required type="password" minLength="8" autoComplete={mode === "login" ? "current-password" : "new-password"}
            value={form.password} onChange={(event) => setForm({ ...form, password: event.target.value })} />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary-button" disabled={busy}>
          {busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create account"}
        </button>
        <button className="text-button" type="button" onClick={() => {
          setMode(mode === "login" ? "register" : "login");
          setError("");
        }}>
          {mode === "login" ? "New to ShelfPulse? Create an account" : "Already have an account? Sign in"}
        </button>
      </form>
    </main>
  );
}

function Dashboard({ session, onSessionChange }) {
  const [shopName, setShopName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  async function createShop(event) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await api("/shops", { method: "POST", body: JSON.stringify({ name: shopName }) });
      onSessionChange(await api("/auth/me"));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    await api("/auth/logout", { method: "POST" });
    onSessionChange(null);
    navigate("/");
  }

  return (
    <main className="dashboard">
      <header className="topbar">
        <a className="brand" href="/">Shelf<span>Pulse</span></a>
        <button className="text-button" onClick={logout}>Sign out</button>
      </header>
      <section className="welcome">
        <p className="eyebrow">Your workspace</p>
        <h1>Good to see you, {session.user.name}.</h1>
        <p>We’re setting up the foundation for a healthier, more predictable shelf.</p>
      </section>
      {session.shops.length === 0 ? (
        <form className="card create-shop" onSubmit={createShop}>
          <p className="eyebrow">First step</p>
          <h2>Create your shop</h2>
          <p>Your shop is private to you until you invite a team member.</p>
          <label>
            Shop name
            <input required maxLength="120" value={shopName}
              onChange={(event) => setShopName(event.target.value)} placeholder="e.g. Green Cross Pharmacy" />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary-button" disabled={busy}>
            {busy ? "Creating…" : "Create shop"}
          </button>
        </form>
      ) : (
        <section className="card shop-card">
          <p className="eyebrow">Your shop</p>
          <h2>{session.shops[0].name}</h2>
          <p className="role-tag">{session.shops[0].role === "OWNER" ? "Owner" : "Staff member"}</p>
          <div className="placeholder">
            <span className="shelf-mark" aria-hidden="true">✳</span>
            <h3>Your shelf starts here</h3>
            <p>Inventory tools will appear as we build the next phase of ShelfPulse.</p>
          </div>
        </section>
      )}
    </main>
  );
}

export default function App() {
  const [session, setSession] = useState(undefined);

  useEffect(() => {
    api("/auth/me")
      .then(setSession)
      .catch(() => setSession(null));
  }, []);

  if (session === undefined) {
    return <main className="loading" aria-label="Loading">Loading ShelfPulse…</main>;
  }

  return (
    <Routes>
      <Route path="/" element={session
        ? <Navigate to="/dashboard" replace />
        : <AuthPage onAuthenticated={setSession} />} />
      <Route path="/dashboard" element={session
        ? <Dashboard session={session} onSessionChange={setSession} />
        : <Navigate to="/" replace />} />
      <Route path="*" element={<Navigate to={session ? "/dashboard" : "/"} replace />} />
    </Routes>
  );
}
