import Link from "next/link";
import "./marketing.css";

export default function NotFound() {
  return (
    <main className="marketing m-not-found">
      <div className="m-orbit" aria-hidden="true"><span className="m-orbit-inner" /></div>
      <div className="m-container">
        <p className="m-kicker">Error 404</p>
        <h1>Page not found.</h1>
        <p className="m-intro">The address may have changed, or the page may have been removed.</p>
        <Link className="m-button m-primary" href="/">Return to FlowReplay</Link>
      </div>
    </main>
  );
}
