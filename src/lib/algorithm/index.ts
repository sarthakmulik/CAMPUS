export {
  bayesianEngagement,
  classifyFormat,
  clearFeatureCache,
  computeRecency,
  extractHashtags,
  extractPostFeatures,
  extractTopicsFromText,
  type ContentFormat,
  type PostFeatures,
} from './features'

export {
  applyTimeDecay,
  applyUserSignal,
  clearUserModel,
  createEmptyModel,
  learnFromSignal,
  loadUserModel,
  mergeExplicitTopics,
  peekUserModel,
  syncExplicitTopicsToScope,
  type ModelSignalInput,
  type SignalType,
  type UserTasteModel,
} from './userModel'

export {
  computeCompatibleForYouScore,
  DEFAULT_ALGORITHM_WEIGHTS,
  diversifySlate,
  getActiveAlgorithmWeights,
  rankDiscoveryPosts,
  rankForYouFeed,
  rankPeopleSuggestions,
  rankReelsFeed,
  scorePost,
  setActiveAlgorithmWeights,
  type AlgorithmWeights,
  type RankedPost,
  type RankingContext,
  type ScoreBreakdown,
} from './ranker'
