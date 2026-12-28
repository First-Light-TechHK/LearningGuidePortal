import { AssessmentError } from "@/contracts/lesson-assessment";
import { matchesExpectedUser } from "@/lib/expectedUser";
import { currentProductUserFromRequest } from "@/services/productAuth";

export async function requireAssessmentUser(request: Request) {
  const user = await currentProductUserFromRequest(request);
  if (!user) throw new AssessmentError("ASSESSMENT_UNAUTHORISED", 401);
  if (!matchesExpectedUser(request, user.id)) throw new AssessmentError("account_changed", 403);
  return user;
}
