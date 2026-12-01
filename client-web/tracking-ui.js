
const TRACKING_API = '/api/tracking/routes';

let editingRouteId = null;
let selectedPoiIds = [];
let routeMapLayer = null;

document.addEventListener('DOMContentLoaded', () => {
    loadSavedRoutes();
    addCreateRouteForm();
});

// Đợi danh sách địa điểm được tải
async function waitForPois() {
    for (let i = 0; i < 40; i++) {
        if (
            typeof state !== 'undefined' &&
            Array.isArray(state.pois) &&
            state.pois.length > 0
        ) {
            return true;
        }

        await new Promise(resolve => setTimeout(resolve, 250));
    }

    return false;
}

// Lấy tên địa điểm
function getPoiName(id) {
    if (
        typeof state === 'undefined' ||
        !Array.isArray(state.pois)
    ) {
        return id;
    }

    const poi = state.pois.find(
        item => String(item.id) === String(id)
    );

    return poi ? poi.name : id;
}

// Tải danh sách tuyến đường
async function loadSavedRoutes() {
    const toursList = document.querySelector('.tours-list');

    if (!toursList) return;

    let section = document.getElementById('savedRoutesSection');

    if (!section) {
        section = document.createElement('div');
        section.id = 'savedRoutesSection';
        section.style.marginTop = '24px';

        section.innerHTML = `
            <h3>Tuyến đường từ hệ thống</h3>
            <p id="routeStatus">Đang tải dữ liệu...</p>
            <div id="savedRoutesList"></div>
        `;

        toursList.appendChild(section);
    }

    const list = document.getElementById('savedRoutesList');
    const status = document.getElementById('routeStatus');

    try {
        const response = await fetch(TRACKING_API);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const routes = await response.json();

        await waitForPois();

        list.replaceChildren();

        const validRoutes = routes.filter(route =>
            route.name && route.name.trim()
        );

        status.textContent =
            `Đã tải ${validRoutes.length} tuyến đường.`;

        validRoutes.forEach(route => {
            const card = document.createElement('div');
            card.className = 'tour-card';
            card.style.marginBottom = '12px';

            const title = document.createElement('h3');
            title.className = 'tour-name';
            title.textContent = route.name;

            const desc = document.createElement('p');
            desc.className = 'tour-desc';

            const names = (route.poiIds || []).map(getPoiName);

            desc.textContent =
                `Mã tuyến: ${route.id} | Điểm đến: ${
                    names.join(' → ') || 'Chưa có'
                }`;

            // Hiển thị thông tin quãng đường đã lưu
            const distanceInfo = document.createElement('p');
            distanceInfo.className = 'tour-desc';

            if (
                route.distanceKm != null &&
                route.durationMinutes != null
            ) {
                distanceInfo.textContent =
                    `Quãng đường: ${Number(route.distanceKm).toFixed(2)} km | ` +
                    `Thời gian: ${Math.round(route.durationMinutes)} phút`;
            } else {
                distanceInfo.textContent =
                    'Chưa có thông tin quãng đường. Nhấn Xem trên bản đồ để tính.';
            }

            // Nút xem tuyến đường
            const mapBtn = document.createElement('button');
            mapBtn.textContent = 'Xem trên bản đồ';
            mapBtn.type = 'button';

            mapBtn.style.cssText =
                'padding:8px 14px;margin:10px 8px 0 0;border:0;border-radius:8px;background:#16a34a;color:white;cursor:pointer;';

            mapBtn.addEventListener('click', () => {
                showRouteOnMap(route);
            });

            // Nút sửa
            const editBtn = document.createElement('button');
            editBtn.textContent = 'Sửa tuyến đường';
            editBtn.type = 'button';

            editBtn.style.cssText =
                'padding:8px 14px;margin:10px 8px 0 0;border:0;border-radius:8px;background:#0284c7;color:white;cursor:pointer;';

            editBtn.addEventListener('click', () => {
                editRoute(route);
            });

            // Nút xóa
            const deleteBtn = document.createElement('button');
            deleteBtn.textContent = 'Xóa tuyến đường';
            deleteBtn.type = 'button';

            deleteBtn.style.cssText =
                'padding:8px 14px;margin-top:10px;border:0;border-radius:8px;background:#dc2626;color:white;cursor:pointer;';

            deleteBtn.addEventListener('click', () => {
                deleteRoute(route.id);
            });

            card.append(
                title,
                desc,
                distanceInfo,
                mapBtn,
                editBtn,
                deleteBtn
            );

            list.appendChild(card);
        });

    } catch (error) {
        status.textContent =
            'Không thể tải tuyến đường: ' + error.message;
    }
}

// Lưu quãng đường và thời gian vào PostgreSQL thông qua API
async function saveRouteMetrics(route, distanceKm, durationMinutes) {
    const response = await fetch(`${TRACKING_API}/${route.id}`, {
        method: 'PUT',

        headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
        },

        body: JSON.stringify({
            name: route.name,
            poiIds: route.poiIds || [],
            distanceKm: distanceKm,
            durationMinutes: durationMinutes
        })
    });

    if (!response.ok) {
        throw new Error(
            `Không lưu được thông tin tuyến đường. HTTP ${response.status}`
        );
    }

    return await response.json();
}

// Hiển thị tuyến đường thực tế bằng OSRM
async function showRouteOnMap(route) {
    if (
        typeof state === 'undefined' ||
        !state.map ||
        typeof L === 'undefined'
    ) {
        alert('Bản đồ chưa được khởi tạo.');
        return;
    }

    const pois = (route.poiIds || [])
        .map(id => state.pois.find(
            item => String(item.id) === String(id)
        ))
        .filter(poi =>
            poi &&
            Number.isFinite(Number(poi.lat)) &&
            Number.isFinite(Number(poi.lng))
        );

    if (pois.length === 0) {
        alert('Tuyến đường không có địa điểm với tọa độ hợp lệ.');
        return;
    }

    if (routeMapLayer) {
        state.map.removeLayer(routeMapLayer);
    }

    routeMapLayer = L.layerGroup().addTo(state.map);

    const coordinates = pois.map(poi => [
        Number(poi.lat),
        Number(poi.lng)
    ]);

    let lineCoordinates = coordinates;
    let distanceText = 'Chưa tính được';
    let durationText = 'Chưa tính được';
    let routeMessage = '';

    let distanceKm = null;
    let durationMinutes = null;
    let metricsSaved = false;

    // Gọi OSRM để tìm đường theo mạng lưới đường phố
    if (pois.length >= 2) {
        try {
            const osrmCoordinates = pois
                .map(poi => `${poi.lng},${poi.lat}`)
                .join(';');

            const url =
                `https://router.project-osrm.org/route/v1/driving/${osrmCoordinates}?overview=full&geometries=geojson&steps=false`;

            const response = await fetch(url);

            if (!response.ok) {
                throw new Error('Không kết nối được dịch vụ tìm đường.');
            }

            const data = await response.json();

            if (
                data.code !== 'Ok' ||
                !data.routes ||
                data.routes.length === 0
            ) {
                throw new Error('Không tìm thấy đường đi.');
            }

            const result = data.routes[0];

            lineCoordinates =
                result.geometry.coordinates.map(point => [
                    point[1],
                    point[0]
                ]);

            distanceKm = result.distance / 1000;
            durationMinutes = result.duration / 60;

            distanceText = distanceKm.toFixed(2) + ' km';
            durationText =
                Math.round(durationMinutes) + ' phút';

            routeMessage = 'Đã tìm được đường đi thực tế.';

            // Gửi quãng đường và thời gian về Backend để lưu
            try {
                await saveRouteMetrics(
                    route,
                    distanceKm,
                    durationMinutes
                );

                metricsSaved = true;

                route.distanceKm = distanceKm;
                route.durationMinutes = durationMinutes;

                // Cập nhật danh sách để hiển thị dữ liệu vừa lưu
                await loadSavedRoutes();

            } catch (saveError) {
                console.error('Lỗi lưu thông tin tuyến đường:', saveError);

                routeMessage +=
                    '\nKhông lưu được quãng đường vào cơ sở dữ liệu: ' +
                    saveError.message;
            }

        } catch (error) {
            console.warn('Lỗi OSRM:', error);

            distanceText = 'Chưa tính được';
            durationText = 'Chưa tính được';

            routeMessage =
                'Không lấy được đường thực tế, đang dùng đường nối dự phòng.';
        }
    } else {
        routeMessage = 'Tuyến đường có một địa điểm.';
    }

    // Vẽ đường đi
    if (lineCoordinates.length >= 2) {
        L.polyline(lineCoordinates, {
            color: '#0284c7',
            weight: 6,
            opacity: 0.85
        }).addTo(routeMapLayer);
    }

    // Đánh số thứ tự địa điểm
    pois.forEach((poi, index) => {
        const numberedIcon = L.divIcon({
            className: 'route-number-marker',

            html: `
                <div style="
                    width:30px;
                    height:30px;
                    display:flex;
                    align-items:center;
                    justify-content:center;
                    background:#0284c7;
                    color:white;
                    border:3px solid white;
                    border-radius:50%;
                    font-weight:bold;
                    font-size:14px;
                    box-shadow:0 2px 6px rgba(0,0,0,0.35);
                ">
                    ${index + 1}
                </div>
            `,

            iconSize: [30, 30],
            iconAnchor: [15, 15]
        });

        L.marker(coordinates[index], {
            icon: numberedIcon
        })
            .bindPopup(
                `<strong>${index + 1}. ${escapeHtml(poi.name)}</strong>`
            )
            .addTo(routeMapLayer);
    });

    // Căn bản đồ theo tuyến đường
    const bounds = L.latLngBounds(lineCoordinates);

    state.map.invalidateSize();

    if (lineCoordinates.length === 1) {
        state.map.setView(lineCoordinates[0], 16);
    } else {
        state.map.fitBounds(bounds, {
            padding: [50, 50],
            maxZoom: 16
        });
    }

    alert(
        `Tuyến đường: ${route.name}\n` +
        `Số địa điểm: ${pois.length}\n` +
        `Tổng quãng đường: ${distanceText}\n` +
        `Thời gian ước tính: ${durationText}\n\n` +
        routeMessage +
        (metricsSaved
            ? '\n\n✓ Đã lưu quãng đường và thời gian vào PostgreSQL.'
            : '')
    );
}

// Làm sạch nội dung HTML
function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, char => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[char]);
}

// Tạo giao diện tạo tuyến đường
function addCreateRouteForm() {
    const toursList = document.querySelector('.tours-list');

    if (
        !toursList ||
        document.getElementById('createRouteSection')
    ) {
        return;
    }

    const section = document.createElement('div');
    section.id = 'createRouteSection';
    section.style.marginTop = '24px';

    section.innerHTML = `
        <h3 id="routeFormTitle">Tạo tuyến đường mới</h3>

        <label for="routeName">Tên tuyến đường</label>

        <input id="routeName" type="text"
            placeholder="Nhập tên tuyến đường"
            style="width:100%;padding:12px;margin:8px 0;border-radius:8px;border:1px solid #ccc;">

        <p>Chọn các địa điểm muốn đến:</p>

        <div id="poiChoices"
            style="display:grid;gap:10px;margin:12px 0;">
        </div>

        <div id="selectedPoiSection"
            style="margin-top:20px;padding:14px;border:1px solid #ddd;border-radius:10px;">

            <h4>Thứ tự các điểm đến</h4>

            <p style="font-size:13px;color:#64748b;">
                Sử dụng nút lên/xuống để thay đổi thứ tự.
            </p>

            <div id="selectedPoiList"></div>
        </div>

        <button id="saveRouteBtn" type="button"
            style="padding:12px 18px;margin-top:15px;border:0;border-radius:8px;background:#0284c7;color:white;cursor:pointer;">
            Lưu tuyến đường
        </button>

        <button id="cancelEditBtn" type="button"
            style="display:none;padding:12px 18px;margin-left:8px;border:0;border-radius:8px;background:#64748b;color:white;cursor:pointer;">
            Hủy sửa
        </button>

        <p id="createRouteStatus"
            style="margin-top:10px;font-weight:600;"></p>
    `;

    toursList.prepend(section);

    renderPoiChoices();
    renderSelectedPoiList();

    let attempts = 0;

    const refresh = () => {
        attempts++;

        if (renderPoiChoices() || attempts >= 20) {
            return;
        }

        setTimeout(refresh, 500);
    };

    refresh();

    document.getElementById('saveRouteBtn')
        .addEventListener('click', saveRoute);

    document.getElementById('cancelEditBtn')
        .addEventListener('click', cancelEdit);
}

// Hiển thị danh sách POI để tích chọn
function renderPoiChoices() {
    const choices = document.getElementById('poiChoices');

    if (!choices) return false;

    if (
        typeof state === 'undefined' ||
        !Array.isArray(state.pois) ||
        state.pois.length === 0
    ) {
        choices.textContent =
            'Đang tải danh sách địa điểm...';

        return false;
    }

    choices.replaceChildren();

    state.pois.forEach(poi => {
        if (!poi.id || !poi.name) return;

        const label = document.createElement('label');

        label.style.cssText =
            'display:flex;align-items:center;gap:8px;';

        const checkbox = document.createElement('input');

        checkbox.type = 'checkbox';
        checkbox.value = String(poi.id);
        checkbox.name = 'routePoi';

        checkbox.checked = selectedPoiIds.includes(
            String(poi.id)
        );

        checkbox.addEventListener('change', () => {
            const id = String(poi.id);

            if (checkbox.checked) {
                if (!selectedPoiIds.includes(id)) {
                    selectedPoiIds.push(id);
                }
            } else {
                selectedPoiIds =
                    selectedPoiIds.filter(item => item !== id);
            }

            renderSelectedPoiList();
        });

        const name = document.createElement('span');
        name.textContent = poi.name;

        label.append(checkbox, name);
        choices.appendChild(label);
    });

    return true;
}

// Hiển thị thứ tự các địa điểm đã chọn
function renderSelectedPoiList() {
    const list = document.getElementById('selectedPoiList');

    if (!list) return;

    list.replaceChildren();

    if (selectedPoiIds.length === 0) {
        const empty = document.createElement('p');

        empty.textContent = 'Chưa chọn địa điểm nào.';
        empty.style.color = '#64748b';

        list.appendChild(empty);
        return;
    }

    selectedPoiIds.forEach((id, index) => {
        const item = document.createElement('div');

        item.style.cssText =
            'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px;margin:6px 0;background:#f1f5f9;border-radius:8px;';

        const name = document.createElement('span');

        name.textContent =
            `${index + 1}. ${getPoiName(id)}`;

        name.style.flex = '1';

        const buttons = document.createElement('div');

        buttons.style.cssText =
            'display:flex;gap:5px;';

        const upBtn = document.createElement('button');

        upBtn.type = 'button';
        upBtn.textContent = '↑';
        upBtn.disabled = index === 0;
        upBtn.title = 'Di chuyển lên';

        upBtn.style.cssText =
            'padding:5px 10px;border:0;border-radius:5px;cursor:pointer;';

        upBtn.addEventListener('click', () => {
            movePoi(index, -1);
        });

        const downBtn = document.createElement('button');

        downBtn.type = 'button';
        downBtn.textContent = '↓';
        downBtn.disabled =
            index === selectedPoiIds.length - 1;

        downBtn.title = 'Di chuyển xuống';

        downBtn.style.cssText =
            'padding:5px 10px;border:0;border-radius:5px;cursor:pointer;';

        downBtn.addEventListener('click', () => {
            movePoi(index, 1);
        });

        const removeBtn = document.createElement('button');

        removeBtn.type = 'button';
        removeBtn.textContent = '✕';
        removeBtn.title = 'Bỏ địa điểm';

        removeBtn.style.cssText =
            'padding:5px 10px;border:0;border-radius:5px;background:#fee2e2;color:#dc2626;cursor:pointer;';

        removeBtn.addEventListener('click', () => {
            removePoi(id);
        });

        buttons.append(upBtn, downBtn, removeBtn);
        item.append(name, buttons);

        list.appendChild(item);
    });
}

// Di chuyển địa điểm lên hoặc xuống
function movePoi(index, direction) {
    const newIndex = index + direction;

    if (
        newIndex < 0 ||
        newIndex >= selectedPoiIds.length
    ) {
        return;
    }

    const temp = selectedPoiIds[index];

    selectedPoiIds[index] = selectedPoiIds[newIndex];
    selectedPoiIds[newIndex] = temp;

    renderSelectedPoiList();
}

// Bỏ địa điểm khỏi tuyến đường
function removePoi(id) {
    selectedPoiIds =
        selectedPoiIds.filter(item => item !== id);

    const checkbox = Array.from(
        document.querySelectorAll('input[name="routePoi"]')
    ).find(input => input.value === id);

    if (checkbox) {
        checkbox.checked = false;
    }

    renderSelectedPoiList();
}

// Chỉnh sửa tuyến đường
function editRoute(route) {
    editingRouteId = route.id;

    selectedPoiIds =
        (route.poiIds || []).map(id => String(id));

    document.getElementById('routeFormTitle').textContent =
        `Chỉnh sửa tuyến đường mã ${route.id}`;

    document.getElementById('routeName').value =
        route.name;

    document.getElementById('saveRouteBtn').textContent =
        'Cập nhật tuyến đường';

    document.getElementById('cancelEditBtn').style.display =
        'inline-block';

    renderPoiChoices();
    renderSelectedPoiList();

    const status =
        document.getElementById('createRouteStatus');

    status.style.color = '#0284c7';
    status.textContent = 'Đang chỉnh sửa tuyến đường.';

    document.getElementById('createRouteSection')
        .scrollIntoView({ behavior: 'smooth' });
}

// Hủy chỉnh sửa
function cancelEdit() {
    editingRouteId = null;
    selectedPoiIds = [];

    document.getElementById('routeFormTitle').textContent =
        'Tạo tuyến đường mới';

    document.getElementById('routeName').value = '';

    document.getElementById('saveRouteBtn').textContent =
        'Lưu tuyến đường';

    document.getElementById('cancelEditBtn').style.display =
        'none';

    document.getElementById('createRouteStatus').textContent =
        '';

    renderPoiChoices();
    renderSelectedPoiList();
}

// Tạo mới hoặc cập nhật tuyến đường
async function saveRoute() {
    const name =
        document.getElementById('routeName').value.trim();

    const status =
        document.getElementById('createRouteStatus');

    if (!name) {
        status.style.color = 'red';
        status.textContent =
            'Vui lòng nhập tên tuyến đường.';
        return;
    }

    if (selectedPoiIds.length === 0) {
        status.style.color = 'red';
        status.textContent =
            'Vui lòng chọn ít nhất một địa điểm.';
        return;
    }

    const button =
        document.getElementById('saveRouteBtn');

    button.disabled = true;

    const isEditing = editingRouteId !== null;

    status.style.color = '#0284c7';

    status.textContent = isEditing
        ? 'Đang cập nhật tuyến đường...'
        : 'Đang lưu tuyến đường...';

    try {
        const url = isEditing
            ? `${TRACKING_API}/${editingRouteId}`
            : TRACKING_API;

        const response = await fetch(url, {
            method: isEditing ? 'PUT' : 'POST',

            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json'
            },

            body: JSON.stringify({
                name,
                poiIds: [...selectedPoiIds]
            })
        });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        await loadSavedRoutes();

        status.style.color = 'green';

        status.textContent = isEditing
            ? '✓ Cập nhật tuyến đường thành công!'
            : '✓ Tạo tuyến đường thành công!';

        editingRouteId = null;
        selectedPoiIds = [];

        document.getElementById('routeFormTitle').textContent =
            'Tạo tuyến đường mới';

        document.getElementById('routeName').value = '';

        document.getElementById('saveRouteBtn').textContent =
            'Lưu tuyến đường';

        document.getElementById('cancelEditBtn').style.display =
            'none';

        renderPoiChoices();
        renderSelectedPoiList();

        setTimeout(() => {
            status.textContent = '';
        }, 3000);

    } catch (error) {
        status.style.color = 'red';

        status.textContent =
            'Thao tác thất bại: ' + error.message;

    } finally {
        button.disabled = false;
    }
}

// Xóa tuyến đường
async function deleteRoute(routeId) {
    const confirmed = confirm(
        `Bạn có chắc chắn muốn xóa tuyến đường mã ${routeId}?`
    );

    if (!confirmed) return;

    try {
        const response = await fetch(
            `${TRACKING_API}/${routeId}`,
            { method: 'DELETE' }
        );

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        alert('Đã xóa tuyến đường thành công!');

        await loadSavedRoutes();

    } catch (error) {
        alert(
            'Xóa tuyến đường thất bại: ' + error.message
        );
    }
}
