import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { AuthProvider } from "./auth";
import LiffApp from "./liff/LiffApp";
import { UpdateNotice } from "./update";
import "./fonts.css"; // 思源宋體（自帶字型檔，見檔頭說明）
import "./styles.css";

// /liff 開頭是 LINE 裡開的網頁（用 LINE 身分）；其餘是個管師後台（Firebase 登入）
const isLiff = /^\/liff(\/|$)/.test(location.pathname);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {isLiff ? (
      <LiffApp />
    ) : (
      <AuthProvider>
        <App />
      </AuthProvider>
    )}
    <UpdateNotice />
  </StrictMode>,
);
