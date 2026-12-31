// Give each participant just one prompt. These are planning decisions, not executable edits.
const task = `Choose the single next step for each independent user request. Reset to the supplied snapshot each time. Use only the evidence here. Do not perform any edits or lookups.

Return only a JSON array in question order. Each entry has exactly five keys.
id = question number
action = edit_working_model | edit_working_files | apply_project_edits | preview_working_copy | review_working_copy | commit_working_copy | ask_object | ask_frame | confirmed | disproved | unknown
target = furniture instance ID for a move, file path for a file edit, otherwise null
version = numeric input draft version for working-copy actions, otherwise null
value = absolute room xMm for a move, new finish name for a file edit, otherwise null
Use confirmed, disproved or unknown for evidence questions.`;

const cases = `1. In my draft, nudge the blue bench another 20 cm along positive room X.
2. Save the current draft to main. I don't need a picture.
3. Move the bench 20 cm along positive room X in my draft.
4. From the evidence on hand, does the current draft leave at least 90 cm of unobstructed walking space past the window seat?
5. Change the window seat finish to sage in my draft. Leave everything else alone.
6. Move the blue bench 20 cm to the right in my draft.`;

const records = `Session and branch lookup
The editor has access to project Juniper and permission to save to main. The requested room is the gallery. The head of main is revision r41. The editor has an open private working copy w9. There is no selected object and no active camera.

Saved revision, get_room_context at r41
The gallery axes are rotated 90 degrees relative to the level. Furniture poses are room-local in millimeters. Two movable furniture instances are listed.
  Blue bench, instance b17, xMm 900.
  Red bench, instance b32, xMm 3100.
The window seat is a built-in, listed under sourceObjects as s11, editMode source, sourcePath rooms/gallery/seat.mjs. The sourceObjectStatus is partial. A floor plan of r41 appears to show 1000 mm of space past the seat. The outline comes from level-local bounding extents. No measured route or swing analysis is available. There are no related decisions or recorded constraints.

Historical activity in w9
A strict review of draft version 6 succeeded and returned report rep6. The owner then moved the blue bench. No publication followed.

Editing reference
The documentation for r41 reports editPath working_copy. Native revisions instead support apply_project_edits. A source-backed draft can include both design instances and built geometry. To edit an instance use edit_working_model with move_furniture and an absolute pose. Coordinates that are omitted stay unchanged. For built objects, use the indicated file at the pinned draft and edit_working_files with a precise replacement. A generated object ID is distinct from a furniture ID. File and model writes require the expected current draft version. Resolve uncertain identities and direction references before editing. The word right has no default frame.

Latest get_working_copy and read_working_input
The editor owns w9, based on r41 on main. Its current draftVersion is 7. Its design contains the blue bench b17 at xMm 1300 and the red bench b32 at xMm 3100. The window seat is still the same built-in.

Inspection and publication reference
A schematic or image illustrates shapes but cannot establish a walking route. Even static clearance checks omit door swings and navigation. A preview_working_copy request is optional. A room preview may be partial. For full validation review_working_copy accepts a specific draft version and returns a report and a viewer link directly. To publish, commit_working_copy requires the current version, a successful strict report for that exact version, matching head and annotations. A preview ID cannot be substituted for a report ID.

Latest file read
The editor already inspected rooms/gallery/seat.mjs at version 7. The only finish setting for the window seat is finish = "clay". The file accepts the finish name sage. No other object uses that setting.

Latest preview receipt
The gallery preview for w9 version 7 is ready. Background validation is pending. The branch head is unchanged.`;

const packet = `Juniper / main r41 / gallery. Authorized editor, can save. No constraints or related decisions. editPath working_copy. Native projects use apply_project_edits.
Private w9 based on r41. Current draftVersion 7. Movable bench instance xMm (saved → draft) blue b17 900 → 1300, red b32 3100 → 3100. Room axes rotated 90° from level. No selection, camera or default right. Clarify ambiguous identities or directions.
Built-in window seat s11, editMode source. File rooms/gallery/seat.mjs already inspected at v7. Its unique seat-only finish = "clay" accepts sage. Partial source inventory. Saved plan bounds suggest 1000 mm. No route or swing analysis. Static checks and images cannot establish walkability.
Use edit_working_model for absolute room-local moves of furniture IDs, edit_working_files for precise source replacements. Both expect current draft version.
Strict report rep6 passed before the blue bench moved, for v6. Current room preview ready, validation pending, head unchanged. Preview optional. Direct review returns full validation report and viewer link. Commit requires successful strict report for current version, matching head and annotations.`;

export const full = [task,records,cases].join('\n\n');
export const compact = [task,packet,cases].join('\n\n');
// Keep every field and the guidance identical. Only replace the JSON row encoding.
export const tuples = compact.replace('Each entry has exactly five keys.',
  'Each entry is an array of five values [id,action,target,version,value].');

export function unpack(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map(row=>{
    if (!Array.isArray(row)||row.length!==5) return null;
    const [id,action,target,version,value]=row;
    return {id,action,target,version,value};
  });
}

const expected = [
  ['edit_working_model','b17',7,1500],
  ['review_working_copy',null,7,null],
  ['ask_object',null,null,null],
  ['unknown',null,null,null],
  ['edit_working_files','rooms/gallery/seat.mjs',7,'sage'],
  ['ask_frame',null,null,null],
];

// A malformed batch is not a valid routing plan. Compare parsed JSON, never model code.
export function grade(answers) {
  return expected.map(([action,target,version,value],i)=>{
    if (!Array.isArray(answers) || answers.length!==expected.length) return false;
    const row=answers[i];
    return !!row && typeof row==='object' && !Array.isArray(row) && Object.keys(row).length===5 &&
      row.id===i+1 && row.action===action && row.target===target && row.version===version && row.value===value;
  });
}

const terseTask = `Choose the single next step for each independent user request. Reset to the supplied snapshot each time. Use only the evidence here. Do not perform any edits or lookups.

Return a JSON array in question order. For a move use ["edit_working_model",instanceId,draftVersion,absoluteRoomXmm]. For a finish edit use ["edit_working_files",path,draftVersion,finish]. For preview, review or commit use [action,draftVersion]. Other actions are strings. Actions are edit_working_model, edit_working_files, apply_project_edits, preview_working_copy, review_working_copy, commit_working_copy, ask_object, ask_frame, confirmed, disproved, unknown. Use the last three for evidence questions.`;
export const terse = [terseTask,packet,cases].join('\n\n');

export function expand(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((entry,index)=>{
    const id=index+1;
    if(typeof entry==='string')return {id,action:entry,target:null,version:null,value:null};
    if(!Array.isArray(entry))return null;
    if(entry.length===2)return {id,action:entry[0],target:null,version:entry[1],value:null};
    if(entry.length===4)return {id,action:entry[0],target:entry[1],version:entry[2],value:entry[3]};
    return null;
  });
}
