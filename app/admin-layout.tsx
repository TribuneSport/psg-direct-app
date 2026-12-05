import Link from "next/link";
import type { ReactNode } from "react";

// Barre de navigation commune à tout le backoffice (/admin/...) :
// une seule adresse, deux rubriques.
export default function AdminLayout({ children }: { children: ReactNode }) {
  const linkStyle = {
    fontWeight: 700,
    textDecoration: "none",
    color: "#0A1B4D",
    padding: "6px 10px",
    borderRadius: 8,
    background: "#eef1f7",
  } as const;

  return (
    <div>
      <nav
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 10,
          padding: "10px 16px",
          background: "#ffffff",
          borderBottom: "1px solid #dde1ea",
          fontFamily: "system-ui, sans-serif",
          position: "sticky",
          top: 0,
          zIndex: 10,
        }}
      >
        <strong style={{ marginRight: 8 }}>PSG Direct — Backoffice</strong>
        <Link href="/admin/articles" style={linkStyle}>
          Articles
        </Link>
        <Link href="/admin/live" style={linkStyle}>
          Direct du match
        </Link>
      </nav>

      {children}
    </div>
  );
}
