// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {InternalLeanIMT, LeanIMTData} from "@zk-kit/lean-imt.sol/InternalLeanIMT.sol";
import {SNARK_SCALAR_FIELD} from "@zk-kit/lean-imt.sol/Constants.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {IIdentityRegistry8004, IReputationRegistry8004} from "./interfaces/IERC8004.sol";
import {TicketBox, ITicketSweeper} from "./TicketBox.sol";

/// @title Receipt8004: paid, anonymous reviews for ERC-8004 agents
/// @notice Paying an ERC-8004 agent through this contract buys exactly one review right. The right
///         is a Semaphore identity commitment placed in the agent's payer group for the payment's
///         size tier. Later, the payer proves in zero knowledge "I am one of the k people who paid
///         this agent" and leaves one review, without revealing which payment was theirs. The
///         review is written to the official ERC-8004 Reputation Registry with this contract as the
///         client, so anyone can read Sybil-resistant scores with
///         getSummary(agentId, [address(this)], "starred", "").
/// @dev Design notes
///      - Reviews cost money that went to the agent, so free Sybil spam stops. Competitor attacks
///        pay the victim. Self-dealing still costs the protocol fee and tips (see README).
///      - Any payment rail works through CREATE2 ticket addresses (see TicketBox).
///      - Nullifiers and the root registry live here (not in a shared Semaphore contract), so nobody
///        can burn a pending review's nullifier by front-running it elsewhere.
///      - Every accepted root records the group size at that root, so a review is always hidden
///        among at least `minAnonSet` payers.
///      - If an agent blocks the ERC-8004 mirror (for example by approving this contract as an
///        operator, which makes giveFeedback treat it as "self-feedback"), the review still counts
///        here and its content is emitted in ReviewContent.
contract Receipt8004 is ITicketSweeper, Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using InternalLeanIMT for LeanIMTData;

    // ------------------------------------------------------------------ constants

    uint8 public constant TIERS = 4;
    uint256 public constant MAX_FEE_BPS = 1_000; // 10%
    uint256 public constant MAX_URI_BYTES = 4_096;
    uint256 public constant MAX_ENDPOINT_BYTES = 256;
    uint256 public constant MIRROR_GAS = 500_000;
    uint256 public constant NATIVE_SEND_GAS = 50_000;
    address public constant NATIVE = address(0);
    string public constant TAG1 = "starred";
    string public constant SCOPE_DOMAIN = "receipt8004.v1";

    // ------------------------------------------------------------------ types

    struct TokenConfig {
        bool enabled;
        uint128 tip; // relayer reward unit, paid in this token
        uint256[4] tierMin; // minimum net payment for tiers 1..4, ascending
    }

    struct Group {
        LeanIMTData tree;
        uint256[] members;
        mapping(uint256 root => uint256 size) rootSize;
        mapping(address token => uint256 amount) stampPool;
    }

    struct AgentStats {
        uint64[4] payers;
        uint64[4] reviews;
        uint64[4] scoreSum;
    }

    /// @notice What a reviewer signs over (through the proof's message).
    struct ReviewData {
        uint256 agentId;
        uint8 tier; // 0..3
        uint8 score; // 0..100, written to ERC-8004 as value with 0 decimals
        string endpoint; // optional: which agent endpoint the review is about
        string feedbackURI; // optional: off-chain or data: URI with the review text
        bytes32 feedbackHash; // optional: hash of the feedbackURI content
        address relayer; // receives one tip from the group's stamp pool (address(0) = none)
        address stampToken; // which token the tip is paid in
    }

    /// @notice A Semaphore v4 proof (same fields as ISemaphore.SemaphoreProof minus message/scope,
    ///         which this contract computes itself).
    struct MembershipProof {
        uint256 merkleTreeDepth;
        uint256 merkleTreeRoot;
        uint256 nullifier;
        uint256[8] points;
    }

    // ------------------------------------------------------------------ immutables and storage

    IIdentityRegistry8004 public immutable identityRegistry;
    IReputationRegistry8004 public immutable reputationRegistry;
    ISemaphoreVerifier public immutable verifier;
    bytes32 public immutable ticketCodeHash;

    address public treasury;
    uint16 public feeBps;
    uint16 public minAnonSet;
    bool public paused;

    mapping(address token => TokenConfig) internal _tokens;
    address[] internal _tokenList;
    mapping(bytes32 groupKey => Group) internal _groups;
    mapping(uint256 agentId => AgentStats) internal _stats;
    mapping(uint256 agentId => mapping(address token => uint256)) public volume;
    mapping(uint256 commitment => bool) public commitmentUsed;
    mapping(uint256 nullifier => bool) public nullifierUsed;
    mapping(address account => mapping(address token => uint256)) public owed;
    mapping(address token => uint256) public liabilities;

    address private transient _sweepToken;

    // ------------------------------------------------------------------ events

    event Paid(
        uint256 indexed agentId,
        uint8 indexed tier,
        address indexed token,
        uint256 amount,
        uint256 fee,
        uint256 commitment,
        uint256 memberIndex,
        uint256 root,
        bool viaTicket
    );
    event PaidWithoutReceipt(uint256 indexed agentId, address indexed token, uint256 amount, uint256 commitment);
    event Reviewed(
        uint256 indexed agentId,
        uint8 indexed tier,
        uint256 nullifier,
        uint8 score,
        uint256 anonymitySet,
        address relayer,
        bool mirrored,
        uint64 feedbackIndex
    );
    event ReviewContent(
        uint256 indexed agentId, uint256 nullifier, string endpoint, string feedbackURI, bytes32 feedbackHash
    );
    event Owed(address indexed account, address indexed token, uint256 amount);
    event Withdrawn(address indexed account, address indexed token, uint256 amount);
    event TokenConfigured(address indexed token, bool enabled, uint256 tip, uint256[4] tierMin);
    event FeeSet(uint16 feeBps);
    event TreasurySet(address treasury);
    event MinAnonSetSet(uint16 minAnonSet);
    event PausedSet(bool paused);
    event StraySwept(address indexed token, uint256 amount);

    // ------------------------------------------------------------------ errors

    error IsPaused();
    error TokenNotEnabled(address token);
    error BadCommitment();
    error Underpaid(uint256 needed, uint256 got);
    error EmptyTicket();
    error BadTier();
    error BadScore();
    error TooLong();
    error UnknownRoot();
    error AnonymitySetTooSmall(uint256 size, uint256 needed);
    error AlreadyReviewed();
    error BadDepth();
    error InvalidProof();
    error NotEnoughGasForMirror();
    error NothingOwed();
    error BadConfig();
    error TransferFailed();

    // ------------------------------------------------------------------ constructor

    constructor(
        IIdentityRegistry8004 identityRegistry_,
        IReputationRegistry8004 reputationRegistry_,
        ISemaphoreVerifier verifier_,
        address treasury_,
        uint16 feeBps_,
        address owner_
    ) Ownable(owner_) {
        if (reputationRegistry_.getIdentityRegistry() != address(identityRegistry_)) revert BadConfig();
        if (treasury_ == address(0) || feeBps_ > MAX_FEE_BPS) revert BadConfig();
        identityRegistry = identityRegistry_;
        reputationRegistry = reputationRegistry_;
        verifier = verifier_;
        treasury = treasury_;
        feeBps = feeBps_;
        minAnonSet = 3;
        ticketCodeHash = keccak256(type(TicketBox).creationCode);
    }

    // ------------------------------------------------------------------ paying

    /// @notice Pay an agent in native BNB and receive one review right for `commitment`.
    function pay(uint256 agentId, uint256 commitment) external payable nonReentrant returns (uint8 tier) {
        return _settle(agentId, commitment, NATIVE, msg.value, false);
    }

    /// @notice Pay an agent in an enabled ERC-20 (approve first) and receive one review right.
    function payToken(uint256 agentId, address token, uint256 amount, uint256 commitment)
        external
        nonReentrant
        returns (uint8 tier)
    {
        if (token == NATIVE) revert TokenNotEnabled(token);
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - before;
        return _settle(agentId, commitment, token, received, false);
    }

    /// @notice Turn whatever was sent to a ticket address into a payment plus a review right.
    /// @dev Permissionless. The caller earns one tip, so keepers and relayers claim tickets for
    ///      payers who must not touch them from a wallet linked to their identity.
    function claim(uint256 agentId, uint256 commitment, address token) external nonReentrant returns (uint8 tier) {
        uint256 nativeBefore = address(this).balance;
        uint256 tokenBefore = token == NATIVE ? 0 : IERC20(token).balanceOf(address(this));

        _sweepToken = token;
        new TicketBox{salt: ticketSalt(agentId, commitment, token)}();
        _sweepToken = address(0);

        uint256 nativeIn = address(this).balance - nativeBefore;
        uint256 received;
        if (token == NATIVE) {
            received = nativeIn;
            nativeIn = 0;
        } else {
            received = IERC20(token).balanceOf(address(this)) - tokenBefore;
        }
        if (received == 0) revert EmptyTicket();
        // Stray BNB sent to a token ticket is forwarded to the agent as a plain payment.
        if (nativeIn > 0) {
            address payee = _payee(agentId);
            _send(payee, NATIVE, nativeIn);
            emit PaidWithoutReceipt(agentId, NATIVE, nativeIn, commitment);
        }
        return _settle(agentId, commitment, token, received, true);
    }

    // ------------------------------------------------------------------ reviewing

    /// @notice Leave one anonymous review as one of the agent's payers in `r.tier`.
    /// @dev Anyone may submit (relayers included). The proof binds every field of `r`, so a relayer
    ///      cannot change the content, the tier, the tip recipient or the tip token.
    function review(ReviewData calldata r, MembershipProof calldata p)
        external
        nonReentrant
        returns (bool mirrored, uint64 feedbackIndex)
    {
        if (r.tier >= TIERS) revert BadTier();
        if (r.score > 100) revert BadScore();
        if (bytes(r.feedbackURI).length > MAX_URI_BYTES || bytes(r.endpoint).length > MAX_ENDPOINT_BYTES) {
            revert TooLong();
        }
        Group storage grp = _groups[groupKey(r.agentId, r.tier)];
        uint256 k = grp.rootSize[p.merkleTreeRoot];
        if (k == 0) revert UnknownRoot();
        if (k < minAnonSet) revert AnonymitySetTooSmall(k, minAnonSet);
        if (nullifierUsed[p.nullifier]) revert AlreadyReviewed();
        if (p.merkleTreeDepth < 1 || p.merkleTreeDepth > 32) revert BadDepth();

        bool ok = verifier.verifyProof(
            [p.points[0], p.points[1]],
            [[p.points[2], p.points[3]], [p.points[4], p.points[5]]],
            [p.points[6], p.points[7]],
            [p.merkleTreeRoot, p.nullifier, _hashField(reviewMessage(r)), _hashField(reviewScope(r.agentId))],
            p.merkleTreeDepth
        );
        if (!ok) revert InvalidProof();
        nullifierUsed[p.nullifier] = true;

        AgentStats storage s = _stats[r.agentId];
        s.reviews[r.tier] += 1;
        s.scoreSum[r.tier] += r.score;

        if (r.relayer != address(0)) {
            uint256 pool = grp.stampPool[r.stampToken];
            uint256 tip = _tokens[r.stampToken].tip;
            uint256 amt = tip < pool ? tip : pool;
            if (amt > 0) {
                grp.stampPool[r.stampToken] = pool - amt;
                liabilities[r.stampToken] -= amt;
                _send(r.relayer, r.stampToken, amt);
            }
        }

        (mirrored, feedbackIndex) = _mirror(r);
        if (!mirrored) emit ReviewContent(r.agentId, p.nullifier, r.endpoint, r.feedbackURI, r.feedbackHash);
        emit Reviewed(r.agentId, r.tier, p.nullifier, r.score, k, r.relayer, mirrored, feedbackIndex);
    }

    // ------------------------------------------------------------------ withdrawals

    /// @notice Withdraw funds that could not be pushed to you (a reverting wallet, for example).
    function withdraw(address token) external nonReentrant {
        uint256 amount = owed[msg.sender][token];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender][token] = 0;
        liabilities[token] -= amount;
        if (token == NATIVE) {
            (bool ok,) = msg.sender.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            IERC20(token).safeTransfer(msg.sender, amount);
        }
        emit Withdrawn(msg.sender, token, amount);
    }

    // ------------------------------------------------------------------ views

    function ticketSalt(uint256 agentId, uint256 commitment, address token) public pure returns (bytes32) {
        return keccak256(abi.encode(agentId, commitment, token));
    }

    /// @notice The address that turns any incoming `token` payment into a review right for `commitment`.
    function ticketAddress(uint256 agentId, uint256 commitment, address token) public view returns (address) {
        bytes32 h = keccak256(
            abi.encodePacked(bytes1(0xff), address(this), ticketSalt(agentId, commitment, token), ticketCodeHash)
        );
        return address(uint160(uint256(h)));
    }

    function sweepToken() external view returns (address) {
        return _sweepToken;
    }

    function groupKey(uint256 agentId, uint8 tier) public pure returns (bytes32) {
        return keccak256(abi.encode(agentId, tier));
    }

    /// @notice The Semaphore scope for an agent. One identity yields one nullifier per scope.
    function reviewScope(uint256 agentId) public view returns (uint256) {
        return uint256(keccak256(abi.encode(SCOPE_DOMAIN, block.chainid, address(this), agentId)));
    }

    /// @notice The Semaphore message a reviewer proves over. It commits to every field of `r`.
    function reviewMessage(ReviewData calldata r) public view returns (uint256) {
        return uint256(
            keccak256(
                abi.encode(
                    block.chainid,
                    address(this),
                    r.agentId,
                    r.tier,
                    r.score,
                    keccak256(bytes(r.endpoint)),
                    keccak256(bytes(r.feedbackURI)),
                    r.feedbackHash,
                    r.relayer,
                    r.stampToken
                )
            )
        );
    }

    function tierWeight(uint8 tier) public pure returns (uint256) {
        if (tier == 0) return 1;
        if (tier == 1) return 3;
        if (tier == 2) return 10;
        if (tier == 3) return 30;
        revert BadTier();
    }

    /// @notice Paid-review score for an agent: the tier-weighted mean rating x100 (0..10000).
    function scoreOf(uint256 agentId)
        external
        view
        returns (uint256 weightedScoreX100, uint256 reviews, uint256 payers)
    {
        AgentStats storage s = _stats[agentId];
        uint256 num;
        uint256 den;
        for (uint8 t = 0; t < TIERS; t++) {
            uint256 w = tierWeight(t);
            num += w * s.scoreSum[t];
            den += w * s.reviews[t];
            reviews += s.reviews[t];
            payers += s.payers[t];
        }
        weightedScoreX100 = den == 0 ? 0 : (num * 100) / den;
    }

    function statsOf(uint256 agentId)
        external
        view
        returns (uint64[4] memory payers, uint64[4] memory reviews, uint64[4] memory scoreSum)
    {
        AgentStats storage s = _stats[agentId];
        return (s.payers, s.reviews, s.scoreSum);
    }

    function groupInfo(uint256 agentId, uint8 tier) external view returns (uint256 size, uint256 depth, uint256 root) {
        Group storage grp = _groups[groupKey(agentId, tier)];
        return (grp.tree.size, grp.tree.depth, grp.tree._root());
    }

    function groupMembers(uint256 agentId, uint8 tier, uint256 start, uint256 count)
        external
        view
        returns (uint256[] memory out)
    {
        uint256[] storage m = _groups[groupKey(agentId, tier)].members;
        if (start >= m.length) return new uint256[](0);
        uint256 end = start + count > m.length ? m.length : start + count;
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; i++) {
            out[i - start] = m[i];
        }
    }

    function rootSize(uint256 agentId, uint8 tier, uint256 root) external view returns (uint256) {
        return _groups[groupKey(agentId, tier)].rootSize[root];
    }

    function stampPool(uint256 agentId, uint8 tier, address token) external view returns (uint256) {
        return _groups[groupKey(agentId, tier)].stampPool[token];
    }

    function tokenConfig(address token) external view returns (bool enabled, uint256 tip, uint256[4] memory tierMin) {
        TokenConfig storage c = _tokens[token];
        return (c.enabled, c.tip, c.tierMin);
    }

    function tokens() external view returns (address[] memory) {
        return _tokenList;
    }

    /// @notice Where payments for an agent go: its ERC-8004 agentWallet, else its owner.
    function payeeOf(uint256 agentId) external view returns (address) {
        return _payee(agentId);
    }

    // ------------------------------------------------------------------ admin

    function setToken(address token, bool enabled, uint128 tip, uint256[4] calldata tierMin) external onlyOwner {
        if (tierMin[0] == 0) revert BadConfig();
        for (uint256 i = 1; i < TIERS; i++) {
            if (tierMin[i] <= tierMin[i - 1]) revert BadConfig();
        }
        TokenConfig storage c = _tokens[token];
        bool known = c.enabled || c.tierMin[0] != 0;
        c.enabled = enabled;
        c.tip = tip;
        c.tierMin = tierMin;
        if (!known) _tokenList.push(token);
        emit TokenConfigured(token, enabled, tip, tierMin);
    }

    function setFee(uint16 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert BadConfig();
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert BadConfig();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @notice A set of one is never anonymous, so the floor is two.
    function setMinAnonSet(uint16 minAnonSet_) external onlyOwner {
        if (minAnonSet_ < 2 || minAnonSet_ > 1024) revert BadConfig();
        minAnonSet = minAnonSet_;
        emit MinAnonSetSet(minAnonSet_);
    }

    /// @notice Pausing stops new payments only. Reviews and withdrawals keep working.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    /// @notice Send funds that nobody is owed (sent here by mistake) to the treasury.
    function sweepStray(address token) external onlyOwner nonReentrant {
        uint256 bal = token == NATIVE ? address(this).balance : IERC20(token).balanceOf(address(this));
        uint256 owedTotal = liabilities[token];
        if (bal <= owedTotal) return;
        uint256 stray = bal - owedTotal;
        _send(treasury, token, stray);
        emit StraySwept(token, stray);
    }

    // ------------------------------------------------------------------ internals

    function _settle(uint256 agentId, uint256 commitment, address token, uint256 amount, bool viaTicket)
        internal
        returns (uint8 tier)
    {
        if (paused) revert IsPaused();
        TokenConfig storage cfg = _tokens[token];
        if (!cfg.enabled) revert TokenNotEnabled(token);
        address payee = _payee(agentId); // reverts for an unknown agent

        bool usable = commitment != 0 && commitment < SNARK_SCALAR_FIELD && !commitmentUsed[commitment];
        if (!usable) {
            if (!viaTicket) revert BadCommitment();
            // A ticket that can never mint a review right (reused or malformed commitment):
            // the payer still meant to pay the agent, so forward everything.
            _send(payee, token, amount);
            emit PaidWithoutReceipt(agentId, token, amount, commitment);
            return type(uint8).max;
        }

        Settlement memory st = _price(cfg, amount, viaTicket);
        tier = st.tier;
        _join(agentId, commitment, token, st);

        _stats[agentId].payers[tier] += 1;
        volume[agentId][token] += st.paid;

        if (viaTicket) _send(msg.sender, token, st.tip);
        _send(treasury, token, st.fee);
        _send(payee, token, st.paid - st.fee);

        _emitPaid(agentId, commitment, token, amount, viaTicket, st);
    }

    struct Settlement {
        uint256 tip;
        uint256 paid;
        uint256 fee;
        uint256 index;
        uint256 root;
        uint8 tier;
    }

    function _emitPaid(
        uint256 agentId,
        uint256 commitment,
        address token,
        uint256 amount,
        bool viaTicket,
        Settlement memory st
    ) internal {
        emit Paid(agentId, st.tier, token, amount, st.fee, commitment, st.index, st.root, viaTicket);
    }

    /// @dev Splits a gross payment into tips, the net amount that sets the tier, and the fee.
    function _price(TokenConfig storage cfg, uint256 amount, bool viaTicket)
        internal
        view
        returns (Settlement memory st)
    {
        st.tip = cfg.tip;
        uint256 tips = viaTicket ? 2 * st.tip : st.tip;
        uint256 needed = tips + cfg.tierMin[0];
        if (amount < needed) revert Underpaid(needed, amount);
        st.paid = amount - tips;
        for (uint8 t = TIERS - 1; t > 0; t--) {
            if (st.paid >= cfg.tierMin[t]) {
                st.tier = t;
                break;
            }
        }
        st.fee = (st.paid * feeBps) / 10_000;
    }

    /// @dev Adds the commitment to the agent's payer group for the tier and records the new root.
    function _join(uint256 agentId, uint256 commitment, address token, Settlement memory st) internal {
        Group storage grp = _groups[groupKey(agentId, st.tier)];
        commitmentUsed[commitment] = true;
        uint256 root = grp.tree._insert(commitment);
        grp.members.push(commitment);
        uint256 size = grp.tree.size;
        grp.rootSize[root] = size;
        st.index = size - 1;
        st.root = root;
        if (st.tip > 0) {
            grp.stampPool[token] += st.tip;
            liabilities[token] += st.tip;
        }
    }

    function _mirror(ReviewData calldata r) internal returns (bool, uint64) {
        // A failure below must be a real revert by the registry, not starvation by the submitter.
        if (gasleft() < (MIRROR_GAS * 64) / 63 + 30_000) revert NotEnoughGasForMirror();
        try reputationRegistry.giveFeedback{gas: MIRROR_GAS}(
            r.agentId,
            int128(uint128(r.score)),
            0,
            TAG1,
            _tierTag(r.tier),
            r.endpoint,
            r.feedbackURI,
            r.feedbackHash
        ) {
            return (true, reputationRegistry.getLastIndex(r.agentId, address(this)));
        } catch {
            return (false, 0);
        }
    }

    function _payee(uint256 agentId) internal view returns (address p) {
        p = identityRegistry.getAgentWallet(agentId);
        if (p == address(0)) p = identityRegistry.ownerOf(agentId);
    }

    /// @dev Push a payment; if the recipient cannot take it, keep it for withdraw().
    function _send(address to, address token, uint256 amount) internal {
        if (amount == 0) return;
        bool ok;
        if (token == NATIVE) {
            (ok,) = to.call{value: amount, gas: NATIVE_SEND_GAS}("");
        } else {
            (bool s, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
            ok = s && (ret.length == 0 ? token.code.length > 0 : (ret.length >= 32 && abi.decode(ret, (bool))));
        }
        if (!ok) {
            owed[to][token] += amount;
            liabilities[token] += amount;
            emit Owed(to, token, amount);
        }
    }

    function _tierTag(uint8 tier) internal pure returns (string memory) {
        if (tier == 0) return "r8004-t1";
        if (tier == 1) return "r8004-t2";
        if (tier == 2) return "r8004-t3";
        return "r8004-t4";
    }

    function _hashField(uint256 x) internal pure returns (uint256) {
        return uint256(keccak256(abi.encodePacked(x))) >> 8;
    }
}
