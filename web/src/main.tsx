import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterLink } from "./lib/router";
import { ToastProvider } from "./lib/ui";
import { AppearanceProvider } from "./lib/appearance";
import { App } from "./App";
import "./styles.css";

const labels = { close: "Close", cancel: "Cancel", confirm: "Confirm", signIn: "Sign in", email: "Email", password: "Password", menu: "Menu", search: "Search", delete: "Delete", save: "Save" } as any;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* Dem UI Dark Glass + the fonts and colors from Settings → Appearance. */}
    <AppearanceProvider labels={labels} Link={RouterLink}>
      <ToastProvider>
        <App />
      </ToastProvider>
    </AppearanceProvider>
  </StrictMode>,
);
