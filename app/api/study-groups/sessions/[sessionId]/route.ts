import { readJsonObject, signedInUser, studyGroupData, studyGroupFailure, unauthenticated } from "@/modules/group-study/http";
import { parseEditSessionBody } from "@/modules/group-study/parsers";
import { studyGroupService } from "@/modules/group-study/runtime";

export async function GET(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  const user = await signedInUser(request);
  if (!user) return unauthenticated();
  const { sessionId } = await context.params;
  try {
    const service = studyGroupService();
    const view = new URL(request.url).searchParams.get("view");
    const input = { actorUserId: user.id, sessionId };
    if (view === "tutor-status") {
      const response = studyGroupData(await service.getSessionTutorStatus(input));
      response.headers.set("Cache-Control", "private, no-store");
      return response;
    }
    return studyGroupData(await service.getSession({ ...input, view: view === "content" ? view : undefined }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ sessionId: string }> }) {
  const user = await signedInUser(request);
  if (!user) return unauthenticated();
  const { sessionId } = await context.params;
  try {
    const body = parseEditSessionBody(await readJsonObject(request));
    return studyGroupData(await studyGroupService().editSession({ actorUserId: user.id, sessionId, ...body }));
  } catch (error) {
    return studyGroupFailure(error);
  }
}
