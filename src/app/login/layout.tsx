import { AuthPageLayout } from "@/components/auth-page-layout";
import { SourceCodeFooter } from "@/components/source-code-link";
import { CafeFront } from "./cafe-front";
import "./login.css";

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <AuthPageLayout>
      <div className="login-screen">
        <CafeFront />
        <main className="min-w-0 text-base">{children}</main>
        <SourceCodeFooter />
      </div>
    </AuthPageLayout>
  );
}
