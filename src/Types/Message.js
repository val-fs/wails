import { proto as WAProto } from '../../WAProto/index.js';
let WAMessageStatus, WAMessageStubType, ScheduledCallType, ScheduledCallEditType, CallLogOutcome, CallLogType, SplitPaymentStatus, P2PPaymentReminderFrequency, P2PPaymentReminderState, ConditionalRevealType, EventResponseType, EventInviteStatus, PrivateProcessingStatus, PaymentInfoStatus, PaymentInfoTxnStatus, VideoQuality, MediaVisibility, HistorySyncType, BusinessBroadcastCampaignStatus, BusinessBroadcastCampaignBBProStatus, KeepType, BotFeedbackKind, CloudAPIThreadControl, MessageAddOnType, ProtocolMessageType, BCallMediaType, SecretEncType, MediaRetryResultType, StatusAttributionType, ForwardOrigin, StatusAudienceType, VideoSourceType, PollType, BotCapabilityType, AssociationType, ThreadType, CarouselCardType, ImageSourceType, BotSessionSource, BotReminderAction, BotReminderFrequency, BotPluginType, BotPluginSearchProvider, BizInteractionPillType, PeerDataOperationRequestType, SocialMediaPostType, AIRichResponseMessageType, AIRichResponseSubMessageType, AISubscriptionRequestType, BotMetricsEntryPoint, BotMetricsThreadEntryPoint, MediaKeyDomain, SessionTransparencyType, ADVEncryptionType, PlaceholderMessageType, SecretEncEncType, ImageMessageSourceType, VideoMessageSourceType, NativeFlowActionType, InteractiveAnnotationType;
export { WAMessageAddressingMode, WAMessageStatus, WAMessageStubType, WAProto, ScheduledCallType, ScheduledCallEditType, CallLogOutcome, CallLogType, SplitPaymentStatus, P2PPaymentReminderFrequency, P2PPaymentReminderState, ConditionalRevealType, EventResponseType, EventInviteStatus, PrivateProcessingStatus, PaymentInfoStatus, PaymentInfoTxnStatus, VideoQuality, MediaVisibility, HistorySyncType, BusinessBroadcastCampaignStatus, BusinessBroadcastCampaignBBProStatus, KeepType, BotFeedbackKind, CloudAPIThreadControl, MessageAddOnType, ProtocolMessageType, BCallMediaType, SecretEncType, MediaRetryResultType, StatusAttributionType, ForwardOrigin, StatusAudienceType, VideoSourceType, PollType, BotCapabilityType, AssociationType, ThreadType, CarouselCardType, ImageSourceType, BotSessionSource, BotReminderAction, BotReminderFrequency, BotPluginType, BotPluginSearchProvider, BizInteractionPillType, PeerDataOperationRequestType, SocialMediaPostType, AIRichResponseMessageType, AIRichResponseSubMessageType, AISubscriptionRequestType, BotMetricsEntryPoint, BotMetricsThreadEntryPoint, MediaKeyDomain, SessionTransparencyType, ADVEncryptionType, PlaceholderMessageType, SecretEncEncType, ImageMessageSourceType, VideoMessageSourceType, NativeFlowActionType, InteractiveAnnotationType };

WAMessageStubType = WAProto.WebMessageInfo.StubType;
WAMessageStatus = WAProto.WebMessageInfo.Status;

ScheduledCallType = WAProto.Message.ScheduledCallCreationMessage.CallType;
ScheduledCallEditType = WAProto.Message.ScheduledCallEditMessage.EditType;
CallLogOutcome = WAProto.Message.CallLogMessage.CallOutcome;
CallLogType = WAProto.Message.CallLogMessage.CallType;
SplitPaymentStatus = WAProto.Message.SplitPaymentParticipant.SplitPaymentStatus;
P2PPaymentReminderFrequency = WAProto.Message.P2PPaymentReminderNotification?.ReminderFrequency;
P2PPaymentReminderState = WAProto.Message.P2PPaymentReminderNotification?.ReminderState;
ConditionalRevealType = WAProto.Message.ConditionalRevealMessage.ConditionalRevealMessageType;
EventResponseType = WAProto.Message.EventResponseMessage.EventResponseType;
EventInviteStatus = WAProto.Message.EventInviteMessage.EventStatus;
PrivateProcessingStatus =
	WAProto.SyncActionValue.PrivateProcessingSettingAction.PrivateProcessingStatus;
BusinessBroadcastCampaignStatus = WAProto.SyncActionValue.BusinessBroadcastCampaignStatus;
BusinessBroadcastCampaignBBProStatus = WAProto.SyncActionValue.BusinessBroadcastCampaignBBProStatus;
PaymentInfoStatus = WAProto.PaymentInfo.Status;
PaymentInfoTxnStatus = WAProto.PaymentInfo.TxnStatus;
VideoQuality = WAProto.ProcessedVideo.VideoQuality;
MediaVisibility = WAProto.MediaVisibility;
HistorySyncType = WAProto.HistorySync.HistorySyncType;
KeepType = WAProto.KeepType;
BotFeedbackKind = WAProto.BotFeedbackMessage.BotFeedbackKind;
CloudAPIThreadControl = WAProto.Message.CloudAPIThreadControlNotification.CloudAPIThreadControl;
MessageAddOnType = WAProto.MessageAddOn.MessageAddOnType;
ProtocolMessageType = WAProto.Message.ProtocolMessage.Type;
BCallMediaType = WAProto.Message.BCallMessage.MediaType;
SecretEncType = WAProto.Message.SecretEncryptedMessage.SecretEncType;
MediaRetryResultType = WAProto.MediaRetryNotification.ResultType;
StatusAttributionType = WAProto.StatusAttribution.Type;
ForwardOrigin = WAProto.ContextInfo.ForwardOrigin;
StatusAudienceType = WAProto.ContextInfo.StatusAudienceMetadata.AudienceType;
VideoSourceType = WAProto.Message.VideoMessage.VideoSourceType;
PollType = WAProto.Message.PollType;
BotCapabilityType = WAProto.BotCapabilityMetadata.BotCapabilityType;
AssociationType = WAProto.MessageAssociation.AssociationType;
ThreadType = WAProto.ThreadID.ThreadType;
CarouselCardType = WAProto.Message.InteractiveMessage.CarouselMessage.CarouselCardType;
ImageSourceType = WAProto.Message.ImageMessage.ImageSourceType;
BotSessionSource = WAProto.BotSessionSource;
BotReminderAction = WAProto.BotReminderMetadata.ReminderAction;
BotReminderFrequency = WAProto.BotReminderMetadata.ReminderFrequency;
BotPluginType = WAProto.BotPluginMetadata.PluginType;
BotPluginSearchProvider = WAProto.BotPluginMetadata.SearchProvider;
BizInteractionPillType = WAProto.ContextInfo.BusinessInteractionPills.PillType;
PeerDataOperationRequestType = WAProto.Message.PeerDataOperationRequestType;
SocialMediaPostType = WAProto.Message.LinkPreviewMetadata.SocialMediaPostType;
AIRichResponseMessageType = WAProto.AIRichResponseMessageType;
AIRichResponseSubMessageType = WAProto.AIRichResponseSubMessageType;
AISubscriptionRequestType = WAProto.AISubscriptionRequestType;
BotMetricsEntryPoint = WAProto.BotMetricsEntryPoint;
BotMetricsThreadEntryPoint = WAProto.BotMetricsThreadEntryPoint;
MediaKeyDomain = WAProto.MediaKeyDomain;
SessionTransparencyType = WAProto.SessionTransparencyType;
ADVEncryptionType = WAProto.ADVEncryptionType;
PlaceholderMessageType = WAProto.Message.PlaceholderMessage.PlaceholderType;
SecretEncEncType = WAProto.Message.SecretEncryptedMessage.SecretEncType;
ImageMessageSourceType = WAProto.Message.ImageMessage.ImageSourceType;
VideoMessageSourceType = WAProto.Message.VideoMessage.VideoSourceType;
NativeFlowActionType =
	WAProto.Message.InteractiveResponseMessage?.NativeFlowResponseMessage?.NativeFlowActionType;
InteractiveAnnotationType = WAProto.HydratedAnnotatedBotMessage?.HydratedAnnotatedMessageType;

var WAMessageAddressingMode
;(function (WAMessageAddressingMode) {
	WAMessageAddressingMode['PN'] = 'pn';
	WAMessageAddressingMode['LID'] = 'lid';
})(WAMessageAddressingMode || (WAMessageAddressingMode = WAMessageAddressingMode = {}));
