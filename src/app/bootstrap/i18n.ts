import { initReactI18next } from "react-i18next";
import i18n from "@/i18n";

// Share the domain translator with hooks, portals and independent React roots.
initReactI18next.init(i18n);

export { applyLocale, default } from "@/i18n";
