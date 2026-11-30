// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {BLS} from "./vendor/randamu/BLS.sol";

interface IUSDC {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address recipient, uint256 amount) external returns (bool);
    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool);
}

contract MarginCallVault {
    string public constant VERSION = "margin-call-vault-v1";
    address public constant HYPER_EVM_USDC = 0xb88339CB7199b77E23DB6E890353E22632Ba630f;
    uint64 public constant GENESIS = 1_727_521_075;
    uint64 public constant PERIOD = 3;
    uint64 public constant WEEK = 7 days;
    uint64 public constant FIRST_MONDAY = 4 days;
    uint256 private constant FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
    string private constant DST = "BLS_SIG_BN254G1_XMD:KECCAK-256_SVDW_RO_NUL_";

    enum Status { Open, Sealed, Rolled, Paid }

    struct DrawWeek {
        uint256 prize;
        bytes32 rosterRoot;
        uint32 entrantCount;
        uint64 beaconRound;
        Status status;
        address winner;
        uint32 winningIndex;
    }

    IUSDC public immutable token;
    address public immutable operator;
    address public immutable reserve;
    address public immutable studio;

    uint256 public cumulativeYield;
    uint256 public cumulativeBuilderFees;
    uint256 public cumulativePrizePaid;
    uint256 public prizeLiability;
    uint256 public reserveAccrued;
    uint256 public studioAccrued;
    mapping(uint64 => DrawWeek) public drawWeeks;
    mapping(bytes32 => bool) public fundedClaims;
    mapping(bytes32 => bool) public fundedSettlements;
    bool private entered;

    error Unauthorized();
    error InvalidConfiguration();
    error InvalidAmount();
    error InexactTransfer();
    error InvalidWeek();
    error InvalidRoster();
    error AlreadySealed();
    error WeekNotSealed();
    error BeaconNotReady();
    error InvalidBeacon();
    error InvalidWinner();
    error InvalidProof();
    error Reentrant();
    error ClaimAlreadyFunded();

    event YieldFunded(uint64 indexed weekStart, uint256 amount, uint256 prize, uint256 reserveShare, uint256 studioShare);
    event ClaimedYieldFunded(bytes32 indexed claimId, bytes32 indexed settlementId, uint256 amount);
    event BuilderFeesFunded(uint256 amount);
    event RevenueReleased(address indexed beneficiary, uint256 amount, bool indexed studioShare);
    event WeekSealed(uint64 indexed weekStart, bytes32 rosterRoot, uint32 entrantCount, uint64 beaconRound, uint256 prize);
    event WeekRolled(uint64 indexed weekStart, uint64 indexed creditedWeek, uint256 prize);
    event WeekPaid(uint64 indexed weekStart, address indexed winner, uint32 winningIndex, uint256 prize, bytes32 randomness);

    modifier onlyOperator() {
        if (msg.sender != operator) revert Unauthorized();
        _;
    }

    modifier nonReentrant() {
        if (entered) revert Reentrant();
        entered = true;
        _;
        entered = false;
    }

    constructor(address tokenAddress, address operatorAddress, address reserveAddress, address studioAddress) {
        if (tokenAddress.code.length == 0 || operatorAddress == address(0) || operatorAddress == address(this) ||
            reserveAddress == address(0) || studioAddress == address(0) ||
            reserveAddress == address(this) || studioAddress == address(this) ||
            (block.chainid == 999 && tokenAddress != HYPER_EVM_USDC)) revert InvalidConfiguration();
        token = IUSDC(tokenAddress);
        operator = operatorAddress;
        reserve = reserveAddress;
        studio = studioAddress;
    }

    function currentWeek() public view returns (uint64) {
        return FIRST_MONDAY + uint64((block.timestamp - FIRST_MONDAY) / WEEK) * WEEK;
    }

    function fundYield(uint256 amount) external onlyOperator nonReentrant {
        allocateYield(amount);
    }

    // The operator certifies the link between the external claim and the received ERC-20 settlement.
    function fundClaimedYield(bytes32 claimId, bytes32 settlementId, uint256 amount) external onlyOperator nonReentrant {
        if (claimId == bytes32(0) || settlementId == bytes32(0)) revert InvalidAmount();
        if (fundedClaims[claimId] || fundedSettlements[settlementId]) revert ClaimAlreadyFunded();
        fundedClaims[claimId] = true;
        fundedSettlements[settlementId] = true;
        allocateYield(amount);
        emit ClaimedYieldFunded(claimId, settlementId, amount);
    }

    function allocateYield(uint256 amount) private {
        if (amount == 0) revert InvalidAmount();
        uint256 next = cumulativeYield + amount;
        (uint256 previousReserve, uint256 previousStudio) = revenueSplit(cumulativeYield);
        (uint256 nextReserve, uint256 nextStudio) = revenueSplit(next);
        uint256 reserveShare = nextReserve - previousReserve;
        uint256 studioShare = nextStudio - previousStudio;
        uint256 prize = amount - reserveShare - studioShare;
        uint64 week = currentWeek();
        cumulativeYield = next;
        drawWeeks[week].prize += prize;
        prizeLiability += prize;
        reserveAccrued += reserveShare;
        studioAccrued += studioShare;
        pullExact(amount);
        emit YieldFunded(week, amount, prize, reserveShare, studioShare);
    }

    // Every complete 20 units allocate 16/3/1. Distinct allocation slots
    // avoid withdrawing an earlier prize unit at a rounding boundary.
    function revenueSplit(uint256 amount) private pure returns (uint256 reserveShare, uint256 studioShare) {
        uint256 cycles = amount / 20;
        uint256 remainder = amount % 20;
        reserveShare = cycles * 3;
        if (remainder >= 7) ++reserveShare;
        if (remainder >= 14) ++reserveShare;
        if (remainder >= 19) ++reserveShare;
        studioShare = cycles;
    }

    function cumulativeStudioYield() external view returns (uint256) {
        return cumulativeYield / 20;
    }

    function fundBuilderFees(uint256 amount) external onlyOperator nonReentrant {
        if (amount == 0) revert InvalidAmount();
        cumulativeBuilderFees += amount;
        studioAccrued += amount;
        pullExact(amount);
        emit BuilderFeesFunded(amount);
    }

    function releaseReserve() external nonReentrant {
        uint256 amount = reserveAccrued;
        if (amount == 0) revert InvalidAmount();
        reserveAccrued = 0;
        sendExact(reserve, amount);
        emit RevenueReleased(reserve, amount, false);
    }

    function releaseStudio() external nonReentrant {
        uint256 amount = studioAccrued;
        if (amount == 0) revert InvalidAmount();
        studioAccrued = 0;
        sendExact(studio, amount);
        emit RevenueReleased(studio, amount, true);
    }

    function sealWeek(uint64 weekStart, bytes32 rosterRoot, uint32 entrantCount) external onlyOperator {
        uint64 current = currentWeek();
        if (weekStart < FIRST_MONDAY || (weekStart - FIRST_MONDAY) % WEEK != 0 || weekStart >= current) revert InvalidWeek();
        if ((rosterRoot == bytes32(0)) != (entrantCount == 0)) revert InvalidRoster();
        DrawWeek storage draw = drawWeeks[weekStart];
        if (draw.status != Status.Open) revert AlreadySealed();
        if (entrantCount == 0) {
            uint256 rolled = draw.prize;
            draw.status = Status.Rolled;
            draw.prize = 0;
            drawWeeks[current].prize += rolled;
            emit WeekRolled(weekStart, current, rolled);
            return;
        }
        uint64 round = uint64((block.timestamp + 90 - GENESIS) / PERIOD) + 2;
        draw.rosterRoot = rosterRoot;
        draw.entrantCount = entrantCount;
        draw.beaconRound = round;
        draw.status = Status.Sealed;
        emit WeekSealed(weekStart, rosterRoot, entrantCount, round, draw.prize);
    }

    function claim(uint64 weekStart, bytes calldata signature, address winner, uint32 index, bytes32[] calldata proof)
        external nonReentrant
    {
        DrawWeek storage draw = drawWeeks[weekStart];
        if (draw.status != Status.Sealed) revert WeekNotSealed();
        if (block.timestamp < GENESIS + (draw.beaconRound - 1) * PERIOD) revert BeaconNotReady();
        bytes32 randomness = checkedBeacon(draw.beaconRound, signature);
        if (winner == address(0) || winner == address(this) ||
            index != selectWinner(randomness, weekStart, draw.rosterRoot, draw.entrantCount)) revert InvalidWinner();
        if (!contains(weekStart, index, winner, proof, draw.rosterRoot, draw.entrantCount)) revert InvalidProof();
        draw.status = Status.Paid;
        draw.winner = winner;
        draw.winningIndex = index;
        uint256 amount = draw.prize;
        prizeLiability -= amount;
        cumulativePrizePaid += amount;
        if (amount != 0) sendExact(winner, amount);
        emit WeekPaid(weekStart, winner, index, amount, randomness);
    }

    function selectWinner(bytes32 randomness, uint64 weekStart, bytes32 root, uint32 count)
        public pure returns (uint32)
    {
        if (count == 0) revert InvalidRoster();
        uint256 threshold = addmod(type(uint256).max, 1, count);
        for (uint32 counter; ; ++counter) {
            uint256 candidate = uint256(keccak256(abi.encodePacked(randomness, weekStart, root, counter)));
            if (candidate >= threshold) return uint32(candidate % count);
        }
        revert InvalidWinner();
    }

    function contains(uint64 weekStart, uint32 index, address entrant, bytes32[] calldata proof, bytes32 root, uint32 count)
        private pure returns (bool)
    {
        uint256 width = count;
        uint256 position = index;
        bytes32 node = keccak256(abi.encodePacked(weekStart, index, entrant));
        uint256 level;
        while (width > 1) {
            if (level == proof.length) return false;
            bytes32 sibling = proof[level++];
            if (position % 2 == 1) {
                node = keccak256(abi.encodePacked(sibling, node));
            } else {
                if (position + 1 == width && sibling != node) return false;
                node = keccak256(abi.encodePacked(node, sibling));
            }
            position /= 2;
            width = (width + 1) / 2;
        }
        return level == proof.length && node == root;
    }

    function checkedBeacon(uint64 round, bytes calldata signature) private view returns (bytes32) {
        if (signature.length != 64) revert InvalidBeacon();
        BLS.PointG1 memory point = BLS.g1Unmarshal(signature);
        if ((point.x == 0 && point.y == 0) || point.x >= FIELD || point.y >= FIELD) revert InvalidBeacon();
        BLS.PointG2 memory key = BLS.PointG2(
            [
                0x0557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f,
                0x07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b382
            ],
            [
                0x297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b,
                0x0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6
            ]
        );
        (bool called, bool verified) = BLS.verifySingle(
            point, key, BLS.hashToPoint(bytes(DST), abi.encodePacked(keccak256(abi.encodePacked(round))))
        );
        if (!called || !verified) revert InvalidBeacon();
        return sha256(signature);
    }

    function pullExact(uint256 amount) private {
        uint256 beforeVault = token.balanceOf(address(this));
        uint256 beforeSender = token.balanceOf(msg.sender);
        if (!token.transferFrom(msg.sender, address(this), amount) ||
            token.balanceOf(address(this)) != beforeVault + amount ||
            token.balanceOf(msg.sender) + amount != beforeSender) revert InexactTransfer();
    }

    function sendExact(address recipient, uint256 amount) private {
        uint256 beforeVault = token.balanceOf(address(this));
        uint256 beforeRecipient = token.balanceOf(recipient);
        if (!token.transfer(recipient, amount) ||
            token.balanceOf(address(this)) + amount != beforeVault ||
            token.balanceOf(recipient) != beforeRecipient + amount) revert InexactTransfer();
    }
}
