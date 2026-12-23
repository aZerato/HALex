import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.js";
import "./styles.css";
import { initI18n } from "./i18n";

// Langue courante (forcée ou navigateur) : `<html lang>`, titre, meta —
// avant le premier rendu (cf. i18n).
initI18n();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
