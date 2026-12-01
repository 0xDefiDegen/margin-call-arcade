// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {MarginCallVault} from "../contracts/MarginCallVault.sol";

interface Vm {
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
    function prank(address sender) external;
}

contract MockUSDC {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public blocked;
    bool public inexact;

    function mint(address account, uint256 amount) external { balanceOf[account] += amount; }
    function blockRecipient(address account) external { blocked = account; }
    function setInexact(bool state) external { inexact = state; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        return move(msg.sender, recipient, amount);
    }

    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool) {
        allowance[sender][msg.sender] -= amount;
        return move(sender, recipient, amount);
    }

    function move(address sender, address recipient, uint256 amount) internal returns (bool) {
        if (recipient == blocked) return false;
        balanceOf[sender] -= amount;
        balanceOf[recipient] += inexact ? amount - 1 : amount;
        return true;
    }
}

contract MarginCallVaultTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant RESERVE = address(10);
    address private constant STUDIO = address(11);
    address private constant THIRD = address(3);
    uint64 private constant DRAW_WEEK = 1_756_684_800;
    uint64 private constant SEAL_TIME = 1_757_520_979;
    uint64 private constant BEACON_TIME = 1_757_521_072;
    uint64 private constant BEACON_ROUND = 10_000_000;
    bytes32 private constant ROOT = 0x2186c8225ccecfc0e91fb5e839e923cd90268fbab32ff06dc2ed862a85b9f5f0;
    // https://api.drand.sh/v2/beacons/evmnet/rounds/10000000
    bytes private constant SIGNATURE = hex"2c7b65b5acfe55256910ca71cf0a0fa71ac34c2a1167f86a22930a03e70ebec00f7a530796e7ee38600b06da0390634a9b154e3eebc3b323dde2111e1c8ebdf3";

    MarginCallVault private vault;
    MockUSDC private token;

    function setUp() public {
        vm.warp(DRAW_WEEK + 1 days);
        token = new MockUSDC();
        vault = new MarginCallVault(address(token), address(this), RESERVE, STUDIO);
        token.mint(address(this), 100_000_000);
        token.approve(address(vault), 100_000_000);
    }

    function liabilityMatchesBalance() private view {
        require(token.balanceOf(address(vault)) == vault.prizeLiability() + vault.reserveAccrued() + vault.studioAccrued());
    }

    function testCumulativeSplitAndSeparateRevenueRelease() external {
        for (uint256 amount = 1; amount <= 60; ++amount) {
            vault.fundYield(1);
            require(vault.prizeLiability() * 5 >= amount * 4);
            if (amount % 20 == 0) {
                require(vault.prizeLiability() == amount * 4 / 5);
                require(vault.reserveAccrued() == amount * 3 / 20);
                require(vault.studioAccrued() == amount / 20);
            }
            liabilityMatchesBalance();
        }
        vault.fundBuilderFees(11);
        require(vault.cumulativeBuilderFees() == 11 && vault.cumulativeStudioYield() == 3);
        require(vault.prizeLiability() == 48 && vault.reserveAccrued() == 9 && vault.studioAccrued() == 14);
        vm.prank(address(42));
        vault.releaseReserve();
        vault.releaseStudio();
        require(token.balanceOf(RESERVE) == 9 && token.balanceOf(STUDIO) == 14);
        require(vault.reserveAccrued() == 0 && vault.studioAccrued() == 0);
        liabilityMatchesBalance();
    }

    function testRejectsBadTransfersAndUnauthorisedCertification() external {
        token.setInexact(true);
        vm.expectRevert(MarginCallVault.InexactTransfer.selector);
        vault.fundYield(20);
        require(vault.cumulativeYield() == 0);
        liabilityMatchesBalance();
        vm.prank(address(40));
        vm.expectRevert(MarginCallVault.Unauthorized.selector);
        vault.fundBuilderFees(20);
        vm.prank(address(40));
        vm.expectRevert(MarginCallVault.Unauthorized.selector);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
    }

    function testClaimFundingConsumesEachReceiptOnceAfterExactTransfer() external {
        bytes32 claimId = keccak256("claim");
        bytes32 settlementId = keccak256("settlement");
        token.setInexact(true);
        vm.expectRevert(MarginCallVault.InexactTransfer.selector);
        vault.fundClaimedYield(claimId, settlementId, 20);
        require(!vault.fundedClaims(claimId) && !vault.fundedSettlements(settlementId));
        require(vault.cumulativeYield() == 0);
        liabilityMatchesBalance();

        token.setInexact(false);
        vault.fundClaimedYield(claimId, settlementId, 20);
        require(vault.fundedClaims(claimId) && vault.fundedSettlements(settlementId));
        require(vault.cumulativeYield() == 20 && vault.prizeLiability() == 16);
        require(vault.reserveAccrued() == 3 && vault.studioAccrued() == 1);
        vm.expectRevert(MarginCallVault.ClaimAlreadyFunded.selector);
        vault.fundClaimedYield(claimId, keccak256("another settlement"), 20);
        vm.expectRevert(MarginCallVault.ClaimAlreadyFunded.selector);
        vault.fundClaimedYield(keccak256("another claim"), settlementId, 20);
        require(vault.cumulativeYield() == 20);
        liabilityMatchesBalance();
    }

    function testVoidRosterRollsToCurrentWeekOnlyAndCannotBeChanged() external {
        vault.fundYield(20);
        vm.expectRevert(MarginCallVault.InvalidWeek.selector);
        vault.sealWeek(DRAW_WEEK, bytes32(0), 0);
        vm.warp(SEAL_TIME);
        vm.expectRevert(MarginCallVault.InvalidRoster.selector);
        vault.sealWeek(DRAW_WEEK, ROOT, 0);
        vault.sealWeek(DRAW_WEEK, bytes32(0), 0);
        (uint256 oldPrize,,,,MarginCallVault.Status status,,) = vault.drawWeeks(DRAW_WEEK);
        (uint256 newPrize,,,,,,) = vault.drawWeeks(vault.currentWeek());
        require(status == MarginCallVault.Status.Rolled && oldPrize == 0 && newPrize == 16);
        vault.fundYield(20);
        (newPrize,,,,,,) = vault.drawWeeks(vault.currentWeek());
        require(newPrize == 32);
        liabilityMatchesBalance();
        vm.expectRevert(MarginCallVault.AlreadySealed.selector);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
    }

    function proof() private pure returns (bytes32[] memory path) {
        bytes32 one = keccak256(abi.encodePacked(DRAW_WEEK, uint32(0), address(1)));
        bytes32 two = keccak256(abi.encodePacked(DRAW_WEEK, uint32(1), address(2)));
        bytes32 three = keccak256(abi.encodePacked(DRAW_WEEK, uint32(2), THIRD));
        path = new bytes32[](2);
        path[0] = three;
        path[1] = keccak256(abi.encodePacked(one, two));
        require(keccak256(abi.encodePacked(path[1], keccak256(abi.encodePacked(three, three)))) == ROOT);
    }

    function testActualEvmnetSignatureOddProofAndPermissionlessRetry() external {
        vault.fundYield(10_000_000);
        vm.warp(SEAL_TIME);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
        (uint256 prize,,uint32 count,uint64 round,MarginCallVault.Status status,,) = vault.drawWeeks(DRAW_WEEK);
        require(prize == 8_000_000 && count == 3 && round == BEACON_ROUND && status == MarginCallVault.Status.Sealed);
        bytes32[] memory path = proof();
        require(vault.selectWinner(sha256(SIGNATURE), DRAW_WEEK, ROOT, 3) == 2);
        vm.expectRevert(MarginCallVault.BeaconNotReady.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        vm.warp(BEACON_TIME);

        vm.expectRevert(MarginCallVault.InvalidBeacon.selector);
        vault.claim(DRAW_WEEK, abi.encodePacked(SIGNATURE, bytes1(0)), THIRD, 2, path);
        vm.expectRevert(MarginCallVault.InvalidBeacon.selector);
        vault.claim(DRAW_WEEK, new bytes(64), THIRD, 2, path);
        bytes memory wrongBeacon = hex"0d23588d3b2457cf1e7a823d0781c3cf67216f7e2500e0048dd82d88b5dbe6c5227d5ed98879a9abd1dda134cb4cc8240284429913029ce22de1a6aa9d548ea9";
        vm.expectRevert(MarginCallVault.InvalidBeacon.selector);
        vault.claim(DRAW_WEEK, wrongBeacon, THIRD, 2, path);
        vm.expectRevert(MarginCallVault.InvalidWinner.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 1, path);
        vm.expectRevert(MarginCallVault.InvalidProof.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, address(4), 2, path);
        bytes32 correctSibling = path[0];
        path[0] = bytes32(uint256(1));
        vm.expectRevert(MarginCallVault.InvalidProof.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        path[0] = correctSibling;

        token.blockRecipient(THIRD);
        vm.expectRevert(MarginCallVault.InexactTransfer.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        liabilityMatchesBalance();
        token.blockRecipient(address(0));
        vm.prank(address(42));
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        require(token.balanceOf(THIRD) == 8_000_000 && vault.cumulativePrizePaid() == 8_000_000);
        (,,,,MarginCallVault.Status paid,address winner,uint32 index) = vault.drawWeeks(DRAW_WEEK);
        require(paid == MarginCallVault.Status.Paid && winner == THIRD && index == 2);
        liabilityMatchesBalance();
        vm.expectRevert(MarginCallVault.WeekNotSealed.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
    }

    // Audit coverage: draw timing, roster binding, accounting and beacon edge cases.

    function testSealedRoundIsAlwaysMoreThanNinetySecondsAhead(uint32 delay) external {
        uint256 sealedAt = uint256(DRAW_WEEK) + 7 days + delay % (52 * 7 days);
        vm.warp(sealedAt);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
        (,,,uint64 round,,,) = vault.drawWeeks(DRAW_WEEK);
        uint256 published = uint256(vault.GENESIS()) + uint256(round - 1) * vault.PERIOD();
        require(published > sealedAt + 90 && published <= sealedAt + 93);
        vm.warp(published - 1);
        vm.expectRevert(MarginCallVault.BeaconNotReady.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, proof());
    }

    function testSplitConservesEveryUnit(uint64[6] calldata amounts) external {
        uint256 total;
        for (uint256 i; i < amounts.length; ++i) {
            uint256 amount = uint256(amounts[i]) % 1_000_000_000_000 + 1;
            token.mint(address(this), amount);
            token.approve(address(vault), amount);
            vault.fundYield(amount);
            total += amount;
            require(vault.cumulativeYield() == total && vault.studioAccrued() == total / 20);
            require(vault.reserveAccrued() >= total / 20 * 3 && vault.reserveAccrued() <= total / 20 * 3 + 3);
            require(vault.prizeLiability() * 5 >= total * 4);
            require(vault.prizeLiability() + vault.reserveAccrued() + vault.studioAccrued() == total);
            liabilityMatchesBalance();
        }
        (uint256 prize,,,,,,) = vault.drawWeeks(vault.currentWeek());
        require(prize == vault.prizeLiability());
    }

    function testWeekBoundariesAndUnsealedWeeksCannotBeDrawnOrClaimed() external {
        vault.fundYield(20);
        bytes32[] memory path = proof();
        vm.expectRevert(MarginCallVault.WeekNotSealed.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        vm.warp(uint256(DRAW_WEEK) + 7 days - 1);
        vm.expectRevert(MarginCallVault.InvalidWeek.selector);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
        vm.warp(uint256(DRAW_WEEK) + 7 days);
        require(vault.currentWeek() == DRAW_WEEK + 7 days);
        vm.expectRevert(MarginCallVault.InvalidWeek.selector);
        vault.sealWeek(DRAW_WEEK + 7 days, ROOT, 3);
        vm.expectRevert(MarginCallVault.InvalidWeek.selector);
        vault.sealWeek(DRAW_WEEK + 14 days, ROOT, 3);
        vm.expectRevert(MarginCallVault.InvalidWeek.selector);
        vault.sealWeek(DRAW_WEEK + 1, ROOT, 3);
        vm.expectRevert(MarginCallVault.InvalidWeek.selector);
        vault.sealWeek(0, ROOT, 3);
        vm.expectRevert(MarginCallVault.InvalidRoster.selector);
        vault.sealWeek(DRAW_WEEK, bytes32(0), 3);
        vm.expectRevert(MarginCallVault.WeekNotSealed.selector);
        vault.claim(DRAW_WEEK + 7 days, SIGNATURE, THIRD, 2, path);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
        vm.expectRevert(MarginCallVault.AlreadySealed.selector);
        vault.sealWeek(DRAW_WEEK, bytes32(0), 0);
        vm.expectRevert(MarginCallVault.AlreadySealed.selector);
        vault.sealWeek(DRAW_WEEK, bytes32(uint256(1)), 1);
        vault.sealWeek(DRAW_WEEK - 7 days, bytes32(0), 0);
        vm.warp(BEACON_TIME + 7 days);
        vm.expectRevert(MarginCallVault.WeekNotSealed.selector);
        vault.claim(DRAW_WEEK - 7 days, SIGNATURE, THIRD, 2, path);
        liabilityMatchesBalance();
    }

    function testMalformedBeaconPointsAndStrayTokensChangeNothing() external {
        uint256 field = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
        vault.fundYield(10_000_000);
        vm.warp(SEAL_TIME);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
        vm.warp(BEACON_TIME);
        bytes32[] memory path = proof();
        (uint256 x, uint256 y) = abi.decode(SIGNATURE, (uint256, uint256));
        bytes[6] memory forged = [
            abi.encodePacked(x, field - y),
            abi.encodePacked(x + field, y),
            abi.encodePacked(x, y + field),
            abi.encodePacked(uint256(1), uint256(2)),
            abi.encodePacked(uint256(1), uint256(3)),
            abi.encodePacked(uint256(0), y)
        ];
        for (uint256 i; i < forged.length; ++i) {
            vm.expectRevert(MarginCallVault.InvalidBeacon.selector);
            vault.claim(DRAW_WEEK, forged[i], THIRD, 2, path);
        }
        token.mint(address(vault), 5);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        require(token.balanceOf(THIRD) == 8_000_000 && vault.prizeLiability() == 0);
        require(token.balanceOf(address(vault)) == vault.reserveAccrued() + vault.studioAccrued() + 5);
    }

    function roster(uint32 count, uint32 index) private pure returns (bytes32 root, bytes32[] memory path) {
        bytes32[] memory nodes = new bytes32[](count);
        for (uint32 i; i < count; ++i) nodes[i] = keccak256(abi.encodePacked(DRAW_WEEK, i, address(uint160(i + 1))));
        bytes32[] memory siblings = new bytes32[](32);
        uint256 depth;
        uint256 width = count;
        uint256 position = index;
        while (width > 1) {
            siblings[depth++] = (position ^ 1) < width ? nodes[position ^ 1] : nodes[position];
            for (uint256 i; i < width; i += 2) {
                nodes[i / 2] = keccak256(abi.encodePacked(nodes[i], i + 1 < width ? nodes[i + 1] : nodes[i]));
            }
            position /= 2;
            width = (width + 1) / 2;
        }
        root = nodes[0];
        path = new bytes32[](depth);
        for (uint256 i; i < depth; ++i) path[i] = siblings[i];
    }

    function resized(bytes32[] memory path, uint256 length) private pure returns (bytes32[] memory copy) {
        copy = new bytes32[](length);
        for (uint256 i; i < length; ++i) copy[i] = i < path.length ? path[i] : path.length == 0 ? bytes32(0) : path[path.length - 1];
    }

    // Roots and winning indices for 1, 2, 5, 8, 13 and 33 entrants come from rosterTree and winningIndex in src/draw-math.mjs.
    function testEveryRosterSizePaysOnlyTheWalletBoundToTheDrawnIndex() external {
        bytes32 randomness = sha256(SIGNATURE);
        require(randomness == 0x8b8535f192275f32bc8532d19f0465f25abc4cb762697236a29665bc5248aa6c);
        (bytes32 known,) = roster(1, 0);
        require(known == 0xb4e2c9c3be2257d6534b29afc85a6fee18b95199a3b8ad178cd82232a25090a3 && vault.selectWinner(randomness, DRAW_WEEK, known, 1) == 0);
        (known,) = roster(2, 0);
        require(known == 0x87a35a85b170db24e5bd9a049ae311735f5fd28ee6b03f8b3e7e397cd3aa1bd0 && vault.selectWinner(randomness, DRAW_WEEK, known, 2) == 0);
        (known,) = roster(5, 0);
        require(known == 0x5731dd2d573eb5edb6b8ab90aa02be360c08d02ef361d256e4d48609f828bdaf && vault.selectWinner(randomness, DRAW_WEEK, known, 5) == 4);
        (known,) = roster(8, 0);
        require(known == 0x9b528c4309ffc4d0113aef75b0d986c5f4200c24d76e24e70cf16e9150ad10c8 && vault.selectWinner(randomness, DRAW_WEEK, known, 8) == 3);
        (known,) = roster(13, 0);
        require(known == 0x83d4dcfe9237b91ca6add0502098671d8d4cb8a570d36ea36af2b0ba950a02a2 && vault.selectWinner(randomness, DRAW_WEEK, known, 13) == 4);
        (known,) = roster(33, 0);
        require(known == 0x876f2d852bc4ea2ce3a3dc6a9082c11825e9bdd957b53d5643bc1cb424a7b360 && vault.selectWinner(randomness, DRAW_WEEK, known, 33) == 7);

        for (uint32 count = 1; count <= 33; ++count) {
            vm.warp(DRAW_WEEK + 1 days);
            vault = new MarginCallVault(address(token), address(this), RESERVE, STUDIO);
            token.approve(address(vault), 20);
            vault.fundYield(20);
            (bytes32 root,) = roster(count, 0);
            vm.warp(SEAL_TIME);
            vault.sealWeek(DRAW_WEEK, root, count);
            vm.warp(BEACON_TIME);
            uint32 drawn = vault.selectWinner(randomness, DRAW_WEEK, root, count);
            require(drawn < count);
            address winner = address(uint160(drawn + 1));
            bytes32[] memory path;
            (root, path) = roster(count, drawn);
            for (uint32 other; other < count; ++other) {
                if (other == drawn) continue;
                (, bytes32[] memory otherPath) = roster(count, other);
                // A genuine entrant with a genuine proof for a position that was not drawn.
                vm.expectRevert(MarginCallVault.InvalidWinner.selector);
                vault.claim(DRAW_WEEK, SIGNATURE, address(uint160(other + 1)), other, otherPath);
                vm.expectRevert(MarginCallVault.InvalidProof.selector);
                vault.claim(DRAW_WEEK, SIGNATURE, address(uint160(other + 1)), drawn, otherPath);
                vm.expectRevert(MarginCallVault.InvalidProof.selector);
                vault.claim(DRAW_WEEK, SIGNATURE, address(uint160(other + 1)), drawn, path);
            }
            vm.expectRevert(MarginCallVault.InvalidWinner.selector);
            vault.claim(DRAW_WEEK, SIGNATURE, winner, count, path);
            vm.expectRevert(MarginCallVault.InvalidProof.selector);
            vault.claim(DRAW_WEEK, SIGNATURE, winner, drawn, resized(path, path.length + 1));
            if (path.length != 0) {
                vm.expectRevert(MarginCallVault.InvalidProof.selector);
                vault.claim(DRAW_WEEK, SIGNATURE, winner, drawn, resized(path, path.length - 1));
            }
            uint256 beforeWinner = token.balanceOf(winner);
            vault.claim(DRAW_WEEK, SIGNATURE, winner, drawn, path);
            require(token.balanceOf(winner) == beforeWinner + 16 && vault.prizeLiability() == 0);
            liabilityMatchesBalance();
            vm.expectRevert(MarginCallVault.WeekNotSealed.selector);
            vault.claim(DRAW_WEEK, SIGNATURE, winner, drawn, path);
        }
    }
}
