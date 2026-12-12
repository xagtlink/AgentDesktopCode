export interface PiGuard { generation:string; nativeSessionId:string|null; nativeTurnId:string|null; targetCommandId:string }
export interface PiTaskSummary {taskId:string;projectId:string;projectName?:string;title?:string;state:string;hasPendingInput?:boolean}
export interface PiProject {projectId:string;name:string;hasUncommittedChanges:boolean}
export interface PiActivity {toolCallId?:string;targetCommandId?:string;cursor:string; kind:string; toolName?:string; detail?:string; result?:string; isError?:boolean; requestKey?:string}
export interface PiReviewSummary {
  turn:string; digest:string; coverage:string; files:number; added:number; removed:number;
  paths:string[]; tests:number; latestTest?:string;
}
export type SurfaceKind='browser'|'window';
export interface WindowTarget {pid:number;windowId:string;title:string;appName:string}
export interface BrowserLocation {execution?:'local'|'aio';environmentId?:string;snapshotDigest?:string;image?:string}
export interface SurfaceInfo extends BrowserLocation {kind:SurfaceKind;session:string;epoch:string;owner:'human'|'pi';mine:boolean;title:string;allowInput:boolean}
export interface SurfaceObservation extends SurfaceInfo {observation?:string;url?:string;text?:string;elements?:{id:string;role:string;label:string;actionable?:boolean}[]}
export interface SurfaceAction {kind:SurfaceKind;action:'open'|'close'|'observe'|'click'|'fill'|'point'|'take'|'give';execution?:'local'|'aio';previewDir?:string;session?:string;epoch?:string;observation?:string;url?:string;target?:WindowTarget;allowInput?:boolean;turn:string;element?:string;text?:string;x?:number;y?:number}
export interface PiSelection {storeId:string;optionsRevision:string;modelRef:string;effort?:string}
export interface PiOptions {
  storeId:string; optionsRevision:string; state:string; reason:string; source:string;
  models:Array<{providerRef:string;providerName:string;modelRef:string;upstreamId:string;efforts:string[]}>;
}
export interface PiView extends PiGuard {
  binding?:{source:string;providerName?:string;modelRef:string;configuredModel:string;actualModel?:string;actualEffort?:string;state:string};
  heldTurns?:Array<{requestKey:string;text:string}>;
  recentTools?:PiActivity[];canStop?:boolean;queuedTurns?:{requestKey:string;text:string}[];
  supportsSurfaces?:boolean;
  taskId:string; storeId:string; projectId:string; segmentId:string; goal:string; state:string; model:string; reason?:string;
  cursor:number; canSteer:boolean; canFollowUp?:boolean; supportsReviewAnchors?:boolean; reviewTurns?:string[]; reviewSummaries?:PiReviewSummary[]; preview:string; messages:{role:string;text:string;turn?:string;reviewAnchor?:PiReviewAnchor}[]; activity:PiActivity[];
  questions:{inputRequestId:string; method:'input'|'confirm'|'select'; title:string; message?:string; options?:string[]}[];
}
export interface PiReviewAnchor {taskId:string; turn:string; digest:string; path:string; side:'old'|'new'; line:number}
export interface PiReview {taskId:string; turn:string; scope?:string; coverage?:string; baseline:string; endTree?:string; digest:string; bounded:boolean;
  files:{path:string;patch:string;status:string}[]; tests:{id:string;command:string;status:string;output:string}[]}
export interface PiPush {taskId:string; status?:string; tools?:PiActivity[]; refresh?:boolean; surfaceChanged?:boolean; deltas?:{cursor:number;text:string}[]}
export interface PiAction {taskId:string; guard:PiGuard; requestId:string; text?:string; reviewAnchor?:PiReviewAnchor; intent?:'followUp'|'steer'|'enqueue'|'stop'; question?:string; answer?:string|boolean}
export interface PiPreset {id:string; label:string; endpoint:string; model:string}
export interface PiModelState {supplier:string; model?:string; presets:PiPreset[]}
export type PiModelChoice = {supplier:'member';memberId:string;model:string}
  | {supplier:'custom';presetId:string}
  | {supplier:'environment'};
export interface PiPresetInput {id?:string; label?:string; endpoint:string; model:string; key:string; session?:string}
export interface PiMember {signedIn:boolean; memberId?:string; models:string[]; userCode?:string; credits?:string; plan?:string}
export interface PiStatus {state:'ready'|'connecting'|'error'; detail?:string}
export interface PiApi {
  surfaces(task:string):Promise<SurfaceInfo[]>;
  windows(task:string):Promise<WindowTarget[]>;
  surfaceAction(task:string,request:string,action:SurfaceAction):Promise<SurfaceObservation>;
  frames(task:string,session:string|null):Promise<void>;
  onFrame(cb:(frame:{task:string;session:string;jpeg?:string;closed?:boolean})=>void):()=>void;
  selectProject():Promise<PiProject|null>;
  modelOptions(project:string):Promise<PiOptions>;
  createTask(project:string,text:string,request:string,selection?:PiSelection):Promise<{taskId:string}>;
  onDirectory(callback:()=>void):()=>void;
  list(cursor?:string):Promise<{storeId:string;selected?:string;items:PiTaskSummary[];pending?:PiTaskSummary[];nextCursor?:string|null}>;
  snapshot(taskId:string):Promise<PiView>;
  watch(taskId:string,cursor:number):Promise<void>;
  review(taskId:string,turn?:string):Promise<PiReview>;
  submit(input:PiAction):Promise<{state:string;requestKey:string}>;
  receipt(taskId:string,key:string):Promise<{state:string;requestKey:string}>;
  status():Promise<PiStatus>;
  member():Promise<PiMember>;
  memberLogin():Promise<{signedIn?:boolean;userCode?:string}>;
  memberCancel():Promise<boolean>;
  memberOpenDevice(code:string):Promise<boolean>;
  modelState():Promise<PiModelState>;
  modelSavePreset(preset:PiPresetInput):Promise<boolean>;
  modelDeletePreset(id:string):Promise<boolean>;
  modelSelect(choice:PiModelChoice):Promise<boolean>;
  onPush(cb:(event:PiPush)=>void):()=>void;
}
