import { AuthPageLayout } from "@/components/auth-page-layout";
import { SourceCodeFooter } from "@/components/source-code-link";

export default function Layout({ children }: { children: React.ReactNode }) {
  return <AuthPageLayout>{children}<SourceCodeFooter /></AuthPageLayout>;
}
