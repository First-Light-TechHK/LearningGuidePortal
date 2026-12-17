import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { PersistedAssessmentDialog } from "../../../components/portal/PersistedAssessmentDialog";
function Fixture() {
  const [open, setOpen] = useState(true);
  return open ? <PersistedAssessmentDialog locale="en-GB" courseId="test" lessonId="lesson" lessonNumber="01" kind="application" onExit={() => setOpen(false)} />
    : <button onClick={() => setOpen(true)}>Open assessment</button>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
