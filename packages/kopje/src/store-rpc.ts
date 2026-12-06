import * as accountActions from "./domain/account-actions";
import * as invitations from "./domain/account-invitations";
import * as accounts from "./domain/accounts";
import * as activities from "./domain/activities";
import {
  ensureInstanceActorKey,
  featuredTagsOfActor,
  getCollection,
  getInstanceActorKey,
  getFetchSigner,
  getInstanceDomain,
  getLocalActor,
  getLocalKey,
  getNodeInfoUsage,
  listLocalKeys,
  listRewrapKeys,
  rewrapLocalKey,
} from "./domain/actors";
import {
  actOnAccount,
  actOnAdminAccount,
  getAdminAccount,
  listAdminAccounts,
  setAccountEmail,
  unsuspendAccount,
  unsuspendAdminAccount,
} from "./domain/admin-accounts";
import { oauthAdminStatus } from "./domain/admin-authority";
import * as adminDomainBlocks from "./domain/admin-domain-blocks";
import { adminMeasure } from "./domain/admin-measures";
import * as announcements from "./domain/announcements";
import * as annualReports from "./domain/annual-reports";
import { checkAdminCredential, checkCredential, checkNotSuspended } from "./domain/auth";
import * as blocks from "./domain/blocks";
import * as cardImages from "./domain/card-images";
import { claimItemChecks, completeItemChecks } from "./domain/collection-checks";
import { runCollectionJobs } from "./domain/collection-jobs";
import * as collections from "./domain/collections";
import * as conversations from "./domain/conversations";
import * as deliveries from "./domain/deliveries";
import * as deliveryHosts from "./domain/delivery-hosts";
import { directory } from "./domain/directory";
import * as endorsements from "./domain/endorsements";
import * as featuredTags from "./domain/featured-tags";
import * as federationReads from "./domain/federation-reads";
import { kvCas, kvDelete, kvGet, kvList, kvSet } from "./domain/fedify-kv";
import * as fieldLinks from "./domain/field-links";
import * as filters from "./domain/filters";
import * as inbox from "./domain/inbox";
import {
  instanceAdminSettings,
  instanceDocument,
  instanceInfo,
  instancePeers,
  instanceRules,
  instanceUsage,
  refreshDomainCount,
  searchPeers,
  setInstanceSettings,
} from "./domain/instance";
import * as instanceActivity from "./domain/instance-activity";
import * as instanceDomainBlocks from "./domain/instance-domain-blocks";
import * as interaction from "./domain/interaction";
import { retryParkedJobs } from "./domain/job-attempts";
import * as linkCards from "./domain/link-cards";
import * as lists from "./domain/lists";
import * as localEmojis from "./domain/local-emojis";
import * as localNotes from "./domain/local-notes";
import * as markers from "./domain/markers";
import * as media from "./domain/media";
import * as mediaProbes from "./domain/media-probes";
import { avActivation } from "./domain/media-processing";
import * as mediaRebuild from "./domain/media-rebuild";
import { moderationLog } from "./domain/moderation-log";
import * as notificationGroups from "./domain/notification-groups";
import * as notificationRequests from "./domain/notification-requests";
import * as notifications from "./domain/notifications";
import * as oauth from "./domain/oauth";
import * as polls from "./domain/polls";
import * as push from "./domain/push";
import * as quoteVerification from "./domain/quote-verification";
import * as quotes from "./domain/quotes";
import * as remoteCollections from "./domain/remote-collections";
import * as remoteMedia from "./domain/remote-media";
import { refreshPoll, resolveSearch } from "./domain/remote-statuses";
import * as replyWalks from "./domain/reply-walks";
import * as reports from "./domain/reports";
import * as scheduled from "./domain/scheduled-statuses";
import { search } from "./domain/search";
import * as setup from "./domain/setup";
import { saveSnapshot } from "./domain/snapshot";
import * as statusActions from "./domain/status-actions";
import * as statuses from "./domain/statuses";
import * as suggestions from "./domain/suggestions";
import { runModerationJobs, suspendAccount } from "./domain/suspension";
import * as tags from "./domain/tags";
import * as timelines from "./domain/timelines";
import * as trends from "./domain/trends";
import * as collectionPages from "./domain/web-pages/collection";
import * as featuredPages from "./domain/web-pages/featured";
import * as followPages from "./domain/web-pages/follows";
import * as interactPages from "./domain/web-pages/interact";
import * as profilePages from "./domain/web-pages/profile";
import * as sitePages from "./domain/web-pages/site";
import * as statusPages from "./domain/web-pages/status";
import * as tagPages from "./domain/web-pages/tags";
import * as webSession from "./domain/web-session";
import type { OperationInput, StoreOperation } from "./platform/store-kernel";

// The Store's RPC methods that run one domain operation and nothing else; the Store defines one method per entry
// (store.ts, defineRpc). docs/engineering.md, "How a request talks to the Store".
export const STORE_RPC = {
  oauthAdmin: oauthAdminStatus,

  setAccountEmail,

  listInvitations: invitations.listInvitations,
  addInvitation: invitations.addInvitation,
  removeInvitation: invitations.removeInvitation,

  instanceAdminSettings,
  setInstanceSettings,

  unsuspendAccount,

  reportTargetPage: reports.reportTargetPage,

  moderationLog,
  setupState: setup.getSetupState,

  // Each setup operation authorizes its setup session or admin itself.
  setupView: setup.setupView,
  beginSetupSession: setup.beginSetupSession,
  endSetupSession: setup.endSetupSession,
  confirmSetupDomain: setup.confirmSetupDomain,
  reserveAccess: setup.reserveAccess,
  checkpointAccess: setup.checkpointAccess,
  completeAccess: setup.completeAccess,
  failAccess: setup.failAccess,
  recordSetupImages: setup.recordSetupImages,
  sendSetupProbe: setup.sendSetupProbe,
  consumeSetupProbe: setup.consumeSetupProbe,
  recordCronRun: setup.recordCronRun,
  chargeSetupTransform: setup.chargeSetupTransform,
  bootstrapInstance: setup.bootstrapInstance,

  // Job rounds, each its own Store call and error boundary (RES-5).
  runInboundJobs: inbox.runInboundJobs,
  runDomainBlockCleanups: blocks.runDomainBlockCleanups,

  runNotificationRequestJobs: notificationRequests.runNotificationRequestJobs,

  runModerationJobs,

  runCollectionJobs,

  // RES-5: a bounded number per call.
  retryParkedJobs,

  claimCollectionSync: remoteCollections.claimCollectionSync,
  completeCollectionRead: remoteCollections.completeCollectionRead,
  completePinFetches: remoteCollections.completePinFetches,
  completeDocumentRefresh: remoteCollections.completeDocumentRefresh,

  claimItemChecks,
  completeItemChecks,

  quoteWork: quotes.quoteWork,
  completeQuote: quoteVerification.completeQuote,
  chargeQuote: quotes.chargeQuote,
  claimQuotes: quotes.claimQuotes,

  claimReplyWalk: replyWalks.claimReplyWalk,
  completeReplyStep: replyWalks.completeReplyStep,
  releaseReplyWalk: replyWalks.releaseReplyWalk,
  startRepliesRefresh: replyWalks.startRepliesRefresh,
  getAsyncRefresh: replyWalks.getAsyncRefresh,

  claimFieldLinks: fieldLinks.claimFieldLinks,
  recordFieldLink: fieldLinks.recordFieldLink,
  finishFieldLinks: fieldLinks.finishFieldLinks,

  claimCards: linkCards.claimCards,
  recordCard: linkCards.recordCard,

  claimCardImages: cardImages.claimCardImages,
  admitCardImage: cardImages.admitCardImage,
  startCardImage: cardImages.startCardImage,
  recordCardImage: cardImages.recordCardImage,

  // At the Store's own time, so every safety window is measured on its clock.
  confirmRemoteMediaDeleted: remoteMedia.confirmRemoteMediaDeleted,
  remoteMediaOrphans: remoteMedia.remoteMediaOrphans,
  remoteMediaSwept: remoteMedia.remoteMediaSwept,
  claimRemoteMedia: remoteMedia.claimRemoteMedia,
  admitRemoteMedia: remoteMedia.admitRemoteMedia,
  recordRemoteMedia: remoteMedia.recordRemoteMedia,

  remoteKey: inbox.getRemoteKey,

  actorState: inbox.getActorState,

  actorGone: inbox.actorGone,

  // R38: advisory, as the writes decide.
  fetchRefused: instanceDomainBlocks.fetchRefused,

  // NET-3: each hop of the cron's web page rounds is admitted as a write.
  webHopRefused: instanceDomainBlocks.webHopRefused,
  inboxOwnerExists: inbox.inboxOwnerExists,

  kvGet,
  kvSet,
  kvDelete,
  kvCas,
  kvList,
  instanceDomain: getInstanceDomain,
  localActor: getLocalActor,

  // DATA-7.
  fetchSigner: getFetchSigner,
  localKey: getLocalKey,
  instanceActorKey: getInstanceActorKey,
  ensureInstanceActorKey,
  localKeys: listLocalKeys,

  rewrapKeys: listRewrapKeys,
  rewrapKey: rewrapLocalKey,
  collection: getCollection,
  featuredTagsCollection: featuredTagsOfActor,
  nodeInfoUsage: getNodeInfoUsage,

  apSite: federationReads.apSite,
  apNodeInfo: federationReads.apNodeInfo,
  apQuoteAuthorization: federationReads.apQuoteAuthorization,
  apEmoji: federationReads.apEmoji,
  apFeaturedCollections: federationReads.apFeaturedCollections,
  apFeaturedCollection: federationReads.apFeaturedCollection,
  apFeaturedItem: federationReads.apFeaturedItem,
  apFeatureAuthorization: federationReads.apFeatureAuthorization,
  saveSnapshot,

  registerApp: oauth.registerApp,

  // Protected operations validate the request's credential in their own transaction (domain/auth.ts).
  checkCredential,
  checkNotSuspended,
  checkAdminCredential,

  noteActivity: instanceActivity.noteActivity,
  appOfCredential: oauth.appOfCredential,
  inspectToken: oauth.inspectToken,
  introspectToken: oauth.introspectToken,
  authorizeContext: oauth.authorizeContext,

  // AUTH-9.
  signInState: invitations.signInState,
  createInvitedAccount: invitations.createInvitedAccount,
  issueCode: oauth.issueCode,
  exchangeCode: oauth.exchangeCode,
  issueAppToken: oauth.issueAppToken,
  revokeToken: oauth.revokeToken,
  sweepOAuth: oauth.sweepOAuth,

  beginWebLogin: webSession.beginWebLogin,
  startWebSession: webSession.startWebSession,
  endWebSession: webSession.endWebSession,
  settingsView: webSession.settingsView,
  revokeAuthorization: webSession.revokeAuthorization,
  revokeOtherSessions: webSession.revokeOtherSessions,

  webSite: sitePages.webSite,
  webAbout: sitePages.webAbout,
  webDocument: sitePages.webDocument,
  webProfilePage: profilePages.webProfilePage,
  webFeaturedPage: featuredPages.webFeaturedPage,
  webCollectionPage: collectionPages.webCollectionPage,
  webFollowsPage: followPages.webFollowsPage,
  webTagPage: tagPages.webTagPage,
  webStatusPage: statusPages.webStatusPage,
  webInteractTarget: interactPages.webInteractTarget,
  embeddedStatus: statusPages.embeddedStatus,
  suspendAccount,
  instanceInfo,
  instanceUsage,
  refreshDomainCount,
  pruneActivity: instanceActivity.pruneActivity,
  instanceRules,

  instanceDocument,

  publicDomainBlocks: instanceDomainBlocks.publicDomainBlocks,
  instancePeers,
  searchPeers,
  getAccount: accounts.getAccount,
  emailSubscriptionTarget: accounts.emailSubscriptionTarget,
  lookupAccount: accounts.lookupAccount,
  verifyCredentials: accounts.verifyCredentials,
  userinfo: accounts.userinfo,
  updateCredentials: accountActions.updateCredentials,
  profile: accountActions.profile,
  updateProfile: accountActions.updateProfile,
  preferences: accounts.preferences,
  relationships: accounts.relationships,
  familiarFollowers: accounts.familiarFollowers,
  searchAccounts: accounts.searchAccounts,
  follow: accountActions.follow,
  unfollow: accountActions.unfollow,
  listFollowRequests: accounts.listFollowRequests,
  answerFollowRequest: accountActions.answerFollowRequest,
  listFollows: accounts.listFollows,

  getAccounts: accounts.getAccounts,
  setNote: accounts.setNote,
  createReport: reports.createReport,

  // R37.
  adminReports: reports.listAdminReports,
  adminReport: reports.getAdminReport,
  updateAdminReport: reports.updateAdminReport,
  actOnReport: reports.actOnReport,

  // R37.
  adminAccounts: listAdminAccounts,
  adminAccount: getAdminAccount,
  actOnAdminAccount,
  adminAccountAction: actOnAccount,
  unsuspendAdminAccount,

  adminDomainBlocks: adminDomainBlocks.listAdminDomainBlocks,
  adminDomainBlock: adminDomainBlocks.getAdminDomainBlock,
  createAdminDomainBlock: adminDomainBlocks.createAdminDomainBlock,
  updateAdminDomainBlock: adminDomainBlocks.updateAdminDomainBlock,
  deleteAdminDomainBlock: adminDomainBlocks.deleteAdminDomainBlock,
  adminFederationGranted: adminDomainBlocks.federationGranted,
  adminDashboardGranted: adminDomainBlocks.dashboardGranted,
  adminMeasure,
  endorse: endorsements.endorse,
  unendorse: endorsements.unendorse,
  listEndorsements: endorsements.listEndorsements,
  accountEndorsements: endorsements.accountEndorsements,

  directory,

  suggestions: suggestions.suggestions,
  dismissSuggestion: suggestions.dismissSuggestion,
  removeFromFollowers: blocks.removeFromFollowers,

  block: blocks.block,
  unblock: blocks.unblock,
  mute: blocks.mute,
  unmute: blocks.unmute,
  listBlocks: blocks.listBlocks,
  listMutes: blocks.listMutes,
  listDomainBlocks: blocks.listDomainBlocks,
  blockDomain: blocks.blockDomain,
  unblockDomain: blocks.unblockDomain,
  previewDomainBlock: blocks.previewDomainBlock,

  listFilters: filters.listFilters,
  getFilter: filters.getFilter,
  createFilter: filters.createFilter,
  updateFilter: filters.updateFilter,
  deleteFilter: filters.deleteFilter,
  listFilterKeywords: filters.listFilterKeywords,
  createFilterKeyword: filters.createFilterKeyword,
  getFilterKeyword: filters.getFilterKeyword,
  updateFilterKeyword: filters.updateFilterKeyword,
  deleteFilterKeyword: filters.deleteFilterKeyword,
  listFilterStatuses: filters.listFilterStatuses,
  createFilterStatus: filters.createFilterStatus,
  getFilterStatus: filters.getFilterStatus,
  deleteFilterStatus: filters.deleteFilterStatus,
  listFiltersV1: filters.listFiltersV1,
  getFilterV1: filters.getFilterV1,
  createFilterV1: filters.createFilterV1,
  updateFilterV1: filters.updateFilterV1,
  deleteFilterV1: filters.deleteFilterV1,

  listLists: lists.listLists,
  getList: lists.getList,
  createList: lists.createList,
  updateList: lists.updateList,
  deleteList: lists.deleteList,
  listAccounts: lists.listAccounts,
  addListAccounts: lists.addListAccounts,
  removeListAccounts: lists.removeListAccounts,
  accountLists: lists.accountLists,

  accountCollections: collections.accountCollections,
  inCollections: collections.inCollections,
  showCollection: collections.showCollection,
  createCollection: collections.createCollection,
  updateCollection: collections.updateCollection,
  deleteCollection: collections.deleteCollection,
  addCollectionItem: collections.addCollectionItem,
  removeCollectionItem: collections.removeCollectionItem,
  prepareItemRevoke: collections.prepareItemRevoke,
  revokeCollectionItem: collections.revokeCollectionItem,
  resolvedCollection: collections.resolvedCollection,
  pruneCollectionItems: collections.pruneCollectionItems,

  listConversations: conversations.listConversations,
  markConversation: conversations.markConversation,
  deleteConversation: conversations.deleteConversation,

  getMarkers: markers.getMarkers,
  saveMarkers: markers.saveMarkers,

  getPoll: polls.getPoll,
  reservePollRefresh: polls.reservePollRefresh,
  refreshPoll,
  vote: polls.vote,

  pollRound: polls.pollRound,

  annualReportState: annualReports.annualReportState,
  generateAnnualReport: annualReports.generateAnnualReport,
  annualReports: annualReports.annualReports,
  annualReport: annualReports.annualReport,
  markAnnualReportRead: annualReports.markAnnualReportRead,

  postStatus: scheduled.postStatus,
  listScheduled: scheduled.listScheduled,
  getScheduled: scheduled.getScheduled,
  updateScheduled: scheduled.updateScheduled,
  deleteScheduled: scheduled.deleteScheduled,

  editStatus: statuses.editStatus,
  editTarget: statuses.editTarget,
  updateInteractionPolicy: statuses.updateInteractionPolicy,
  postTargets: statuses.postTargets,
  prepareRevoke: statuses.prepareRevoke,
  revokeQuote: statuses.revokeQuote,
  prepareDelete: statuses.prepareDelete,
  deleteStatus: statuses.deleteStatus,
  getStatus: statuses.getStatus,
  statusContext: statuses.statusContext,
  statusHistory: statuses.statusHistory,
  statusSource: statuses.statusSource,
  favourite: statuses.favourite,
  unfavourite: statuses.unfavourite,
  reblog: statuses.reblog,
  unreblog: statuses.unreblog,
  bookmark: statuses.bookmark,
  unbookmark: statuses.unbookmark,
  interactors: statuses.interactors,
  statusQuotes: statuses.statusQuotes,

  getStatuses: statuses.getStatuses,
  pin: statusActions.pin,
  unpin: statusActions.unpin,
  muteConversation: statusActions.muteConversation,
  unmuteConversation: statusActions.unmuteConversation,
  homeTimeline: timelines.homeTimeline,
  listTimeline: timelines.listTimeline,
  publicTimeline: timelines.publicTimeline,
  tagTimeline: timelines.tagTimeline,
  linkTimeline: timelines.linkTimeline,

  tag: tags.getTag,
  followTag: tags.followTag,
  unfollowTag: tags.unfollowTag,
  featureTag: tags.featureTagOperation,
  unfeatureTag: tags.unfeatureTagOperation,
  followedTags: tags.followedTags,
  featuredTagSuggestions: tags.featuredTagSuggestions,
  listFeaturedTags: featuredTags.listFeaturedTags,
  createFeaturedTag: featuredTags.createFeaturedTag,
  deleteFeaturedTag: featuredTags.deleteFeaturedTag,
  accountFeaturedTags: featuredTags.accountFeaturedTags,
  accountStatuses: timelines.accountStatuses,
  bookmarksList: timelines.bookmarks,
  favouritesList: timelines.favourites,
  listNotifications: notifications.listNotifications,
  getNotification: notifications.getNotification,
  dismissNotification: notifications.dismissNotification,
  clearNotifications: notifications.clearNotifications,

  listGroupedNotifications: notificationGroups.listGroupedNotifications,
  getNotificationGroup: notificationGroups.getNotificationGroup,
  notificationGroupAccounts: notificationGroups.notificationGroupAccounts,
  dismissNotificationGroup: notificationGroups.dismissNotificationGroup,
  unreadNotificationCount: notificationGroups.unreadCount,
  unreadNotificationGroupCount: notificationGroups.unreadGroupCount,

  getNotificationPolicy: notificationRequests.getNotificationPolicy,
  updateNotificationPolicy: notificationRequests.updateNotificationPolicy,
  listNotificationRequests: notificationRequests.listNotificationRequests,
  getNotificationRequest: notificationRequests.getNotificationRequest,
  acceptNotificationRequest: notificationRequests.acceptNotificationRequest,
  dismissNotificationRequest: notificationRequests.dismissNotificationRequest,
  acceptNotificationRequests: notificationRequests.acceptNotificationRequests,
  dismissNotificationRequests: notificationRequests.dismissNotificationRequests,
  notificationRequestsMerged: notificationRequests.notificationRequestsMerged,

  createPushSubscription: push.createPushSubscription,
  getPushSubscription: push.getPushSubscription,
  updatePushSubscription: push.updatePushSubscription,
  deletePushSubscription: push.deletePushSubscription,
  claimPushes: push.claimPushes,
  confirmPush: push.confirmPush,
  completePush: push.completePush,

  completeMedia: media.completeMedia,
  abandonMedia: media.abandonMedia,
  removeProfileImage: media.removeProfileImage,
  dueOrphans: media.dueOrphans,
  forgetOrphans: media.forgetOrphans,
  expiredMedia: media.expiredMedia,
  purgeMedia: media.purgeMedia,
  releasedThumbnails: media.releasedThumbnails,
  forgetThumbnailFiles: media.forgetThumbnailFiles,

  // At the Store's own time, so the lease and the fences that read it share one clock.
  mediaRebuildCandidates: mediaRebuild.rebuildCandidates,
  mediaRebuildRowLive: mediaRebuild.rebuildRowLive,
  chargeMediaRebuild: mediaRebuild.chargeRebuild,
  recordMediaRebuild: mediaRebuild.recordRebuild,
  finishMediaRebuild: mediaRebuild.finishRebuild,
  recordMediaRebuildSmall: mediaRebuild.recordRebuildSmall,
  recordMediaRebuildStill: mediaRebuild.recordAvStill,
  fallbackMediaRebuild: mediaRebuild.fallbackAvRebuild,
  claimMediaRebuildProbe: mediaRebuild.claimRebuildProbe,
  recordMediaRebuildProbe: mediaRebuild.recordRebuildProbe,

  // At the Store's own time.
  claimMediaProbe: mediaProbes.claimProbe,
  recordMediaProbeResult: mediaProbes.recordProbeResult,
  recordMediaInfrastructureFailure: mediaProbes.recordInfrastructureFailure,
  mediaProbeRecords: mediaProbes.probeRecords,
  avActivation,

  // At the Store's own time, so the writer deadline is judged on one clock.
  reserveEmoji: localEmojis.reserveEmoji,
  completeEmoji: localEmojis.completeEmoji,
  abandonEmoji: localEmojis.abandonEmoji,
  updateEmoji: localEmojis.updateEmoji,
  adminEmojis: localEmojis.adminEmojis,
  customEmojis: localEmojis.customEmojis,

  // At the Store's own time.
  listAnnouncements: announcements.listAnnouncements,
  dismissAnnouncement: announcements.dismissAnnouncement,
  reactToAnnouncement: announcements.reactToAnnouncement,
  unreactToAnnouncement: announcements.unreactToAnnouncement,
  createAnnouncement: announcements.createAnnouncement,
  updateAnnouncement: announcements.updateAnnouncement,
  publishAnnouncement: announcements.publishAnnouncement,
  unpublishAnnouncement: announcements.unpublishAnnouncement,
  deleteAnnouncement: announcements.deleteAnnouncement,
  adminAnnouncements: announcements.adminAnnouncements,
  announcementRound: announcements.announcementRound,

  trendingTags: trends.trendingTags,
  trendingStatuses: trends.trendingStatuses,
  trendingLinks: trends.trendingLinks,

  // Each at the Store's own time.
  adminTrendTags: trends.adminTrendTags,
  adminTrendStatuses: trends.adminTrendStatuses,
  reviewTrendTag: trends.reviewTrendTag,
  reviewTrendStatus: trends.reviewTrendStatus,
  adminTrendLinks: trends.adminTrendLinks,
  adminTrendPublishers: trends.adminTrendPublishers,
  reviewTrendLink: trends.reviewTrendLink,
  reviewTrendPublisher: trends.reviewTrendPublisher,
  trendsRound: trends.trendsRound,

  search,

  resolveSearch,

  resolveInteraction: interaction.resolveInteraction,
  webFollow: interaction.webFollow,

  claimDeliveries: deliveries.claimDeliveries,
  confirmDelivery: deliveries.confirmDelivery,
  completeDelivery: deliveries.completeDelivery,
  deliveriesReport: deliveries.deliveriesReport,
  retryDeliveries: deliveries.retryDeliveries,
  sweepDeliveries: deliveries.sweepDeliveries,
  // RES-5.
  deliveryHosts: deliveryHosts.deliveryHostsPage,
  stopDeliveryHost: deliveries.stopDeliveryHost,
  restartDeliveryHost: deliveryHosts.restartDeliveryHost,

  // VIS-4.
  localNote: localNotes.getLocalNote,
  legacyObject: activities.getLegacyObject,
  outbox: localNotes.getOutbox,
  featured: localNotes.getFeatured,
} satisfies Record<string, StoreOperation<never, unknown>>;

type Registry = typeof STORE_RPC;

type RpcMethod<Op extends StoreOperation<never, unknown>> = [OperationInput<Op>] extends [undefined | void]
  ? (callerBuild: string) => Promise<ReturnType<Op["run"]>>
  : (callerBuild: string, input: OperationInput<Op>) => Promise<ReturnType<Op["run"]>>;

export type StoreRpc = { [K in keyof Registry]: RpcMethod<Registry[K]> };

// Throws when a name is already a method, so an entry never shadows a hand-written method or is shadowed by one.
export function defineRpc<T extends object>(
  prototype: T,
  registry: Readonly<Record<string, StoreOperation<never, unknown>>>,
  run: (self: T, operation: StoreOperation<never, unknown>, callerBuild: string, input: unknown) => Promise<unknown>,
): void {
  for (const [name, operation] of Object.entries(registry)) {
    if (name in prototype) {
      throw new Error(`Store RPC ${name} is both a registry entry and a method`);
    }
    const method = {
      [name](this: T, callerBuild: string, input?: unknown) {
        return run(this, operation, callerBuild, input);
      },
    }[name];
    // As a class body defines a method: not enumerable.
    Object.defineProperty(prototype, name, { value: method, writable: true, configurable: true });
  }
}
