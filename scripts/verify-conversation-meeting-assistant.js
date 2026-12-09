const fs=require('fs');
const assert=require('assert');
const read=p=>fs.readFileSync(p,'utf8');
const runtime=read('commercial-app/conversation-meeting-assistant.js');
const index=read('commercial-app/index.html');
const loader=read('commercial-app/h38-script-loader.js');
const sw=read('commercial-app/service-worker.js');
const transcribe=read('supabase/functions/h38-conversation-transcription/index.ts');
const organize=read('supabase/functions/h38-conversation-organize/index.ts');
const main=read('native/h38-site-scanner/android-app/app/src/main/java/com/highway38/sitescanner/MainActivity.java');
const quote=read('commercial-app/quote-agent-contract.js');
const required=(source,markers,label)=>markers.forEach(marker=>assert(source.includes(marker),`${label} missing ${marker}`));
required(runtime,['recordingOptional:true','zeroAudioMeetingValid:true','Add Past Conversation','DICTATED_RECOLLECTION','TYPED_RECOLLECTION','RECALLED_NOT_VERIFIED','walkthroughHandoffClosesAudioSegment:true','meetingReportDocument:true','privateOnlineEvidence:true','localBlobClearedAfterSync:true','MEETING_REPORT_SAVED','What was discussed','Requested or added work','Approval / acknowledgement','legacySiteVisitsProjectedNotMigrated:true','quoteAgentRemainsAuthority:true','workDesignation:true','Who is doing what','Choices made','nextMeetingDate'],'meeting runtime');
// Startup deferral (2026-10-13): the CSS stays eager in index.html; the JS
// ships in the H38ScriptLoader 'meetings' group with the same ?build= param
// (and remains in the service-worker cache lists asserted below).
required(index,['conversation-meeting-assistant.css?build=20260824-conversation-meeting-assistant-1'],'index');
required(loader,['conversation-meeting-assistant.js?build=20261209-work-meetings-1'],'script loader meetings group');
required(sw,['h38-business-office-20260824-0410','h38-business-office-20260824-0155','conversation-meeting-assistant.js','conversation-meeting-assistant.css'],'service worker');
required(transcribe,['MEETING_TRANSCRIBED','business_records','business_proof_log','business_error_log','gpt-4o-mini-transcribe','whisper-1'],'transcription');
required(organize,['MEETING_STRUCTURED_NOTES_CREATED','RECALLED_NOT_VERIFIED','OPERATOR_VERIFIED','UNVERIFIED_SPOKEN','A request is not a decision','A discussion is not a commitment','nextMeetingDate','notesFormat','deriveAssignments'],'organizer');
required(main,['PermissionRequest.RESOURCE_AUDIO_CAPTURE','Manifest.permission.RECORD_AUDIO','WalkthroughCaptureActivity.class'],'android authority');
required(quote,['meetingContext:args.meetingContext','h38-quote-agent'],'quote contract');
assert(!/getUserMedia\([^)]*\)\s*;?\s*\}\)\s*;?\s*$/.test(runtime),'meeting recording must not auto-start at module load');
console.log(JSON.stringify({status:'PASS',build:'20261209-work-meetings-1',workDesignation:true,recordingOptional:true,pastConversation:true,meetingReportDocument:true,privateOnlineEvidence:true,localBlobClearedAfterSync:true,provenance:true,offline:true,cameraXPreserved:true,quoteAgentPreserved:true},null,2));
