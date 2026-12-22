use std::collections::BTreeMap;

use async_trait::async_trait;
use faf_domain::state::{
    AccountLookupMatch, AvailableAvatar, MatchmakerPlayerProfile, PlayerCardProfile,
    PlayerLeaguePlacement, PlayerMapStats, PlayerSummary, RatingHistoryPage, RatingHistoryQuery,
};

use super::RequestError;

#[async_trait]
pub trait PlayerCardPort: Send + Sync {
    /// Accounts whose login starts with `query`.
    ///
    /// For pickers, so a tournament entry can carry a real account instead of
    /// a typed name. Returns at most `limit`; an empty or too-short query
    /// returns nothing rather than the first page of every account on FAF.
    async fn search_players(
        &self,
        query: &str,
        limit: i32,
    ) -> Result<Vec<PlayerSummary>, RequestError>;

    /// Accounts whose current login or any former name starts with `query`,
    /// current logins first (#315). Nothing for a query under three characters.
    /// Defaults to nothing, which is what a stub needs.
    async fn lookup_accounts(
        &self,
        _query: &str,
        _limit: usize,
    ) -> Result<Vec<AccountLookupMatch>, RequestError> {
        Ok(Vec::new())
    }

    /// Resolve a batch of exact logins in one request.
    ///
    /// One request rather than one per name: a signup thread routinely holds
    /// thirty of them, and thirty round trips would be both slow and rude to
    /// the API. Names that match nothing are simply absent from the result.
    async fn players_by_login(&self, logins: &[String])
        -> Result<Vec<PlayerSummary>, RequestError>;

    /// Resolve a batch of account ids in one request.
    async fn players_by_id(&self, ids: &[i32]) -> Result<Vec<PlayerSummary>, RequestError>;

    /// The logins of FAF's moderators and administrators: the members of the
    /// public user groups that hold those roles. For the chat's "Moderators &
    /// admins" category. Nobody, by default, for an adapter with no API.
    async fn staff_logins(&self) -> Result<Vec<String>, RequestError> {
        Ok(Vec::new())
    }

    async fn load_profile(
        &self,
        player_id: Option<i32>,
        login: &str,
    ) -> Result<PlayerCardProfile, String>;
    async fn load_matchmaker_profile(
        &self,
        player_id: i32,
        login: &str,
    ) -> Result<MatchmakerPlayerProfile, String>;

    /// Active league placements for a batch of players, by id, highest
    /// division first.
    ///
    /// One request for the whole party rather than one per seat: Java's
    /// `PartyMemberItemController` asks per member, but a party is at most
    /// four people and the score endpoint filters on `loginId=in=(...)`. An
    /// id with no active placement is absent from the result; the caller
    /// records the absence so it is not asked again.
    async fn load_league_placements(
        &self,
        player_ids: &[i32],
    ) -> Result<BTreeMap<i32, Vec<PlayerLeaguePlacement>>, String>;

    async fn load_rating_history(
        &self,
        query: &RatingHistoryQuery,
    ) -> Result<RatingHistoryPage, String>;

    /// Every game this player has finished, folded into per-map records.
    ///
    /// Separate from [`Self::load_profile`] because it walks the whole history
    /// rather than reading one document, and the profile's identity should not
    /// wait for it.
    async fn load_map_stats(&self, player_id: i32) -> Result<PlayerMapStats, String>;

    /// [`Self::load_map_stats`] over at most the `limit` most recent games,
    /// reported as truncated when there were more (#440). What a profile
    /// opens on: the whole history is dozens of requests for a long one.
    ///
    /// Defaults to the whole scan, for ports with nothing to page.
    async fn load_recent_map_stats(
        &self,
        player_id: i32,
        limit: usize,
    ) -> Result<PlayerMapStats, String> {
        let _ = limit;
        self.load_map_stats(player_id).await
    }

    /// The avatars the signed-in player `player_id` may wear: their avatar
    /// assignments in the FAF API.
    ///
    /// Avatars are listed and chosen through the API, no longer over the
    /// lobby protocol, whose avatar commands are on their way out (#861). The
    /// Java client made the same move (`AvatarService.getAvailableAvatars`).
    ///
    /// Defaults to a refusal, for ports with no API behind them.
    async fn own_avatars(&self, player_id: i32) -> Result<Vec<AvailableAvatar>, String> {
        let _ = player_id;
        Err("Avatars are not available here.".into())
    }

    /// Wear the avatar at `url`, one of [`Self::own_avatars`] in the spelling
    /// it was listed with, or none for `None`.
    ///
    /// The API stores the choice and tells the lobby server, which sends the
    /// new avatar to everyone in a `player_info`.
    async fn wear_avatar(&self, player_id: i32, url: Option<&str>) -> Result<(), String> {
        let _ = (player_id, url);
        Err("Avatars are not available here.".into())
    }
}
