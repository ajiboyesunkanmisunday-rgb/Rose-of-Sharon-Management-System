import PublicFormRedirect from "@/components/PublicFormRedirect";
import { PUBLIC_FORMS } from "@/lib/publicForms";

export default function MemberRegisterPage() {
  return <PublicFormRedirect to={PUBLIC_FORMS.member} />;
}
